/**
 * 只读目录路由，向设置页提供真正能回放示范的供应商模型路线；过滤依赖模型识别、
 * 线路承载方式与运行期门控，设置页不自行猜测。
 */
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import {
  REASONING_SEED_ROUTES_PATH,
  type ReasoningSeedProviderInfo,
  type ReasoningSeedProviderState,
  type ReasoningSeedRouteOption,
} from '../../../shared/reasoning-seed-models.ts'
import { ALIBABA_TOKEN_PLAN_PROVIDER_NAME } from '../../../shared/alibaba-token-plan-contracts.ts'
import { CLINE_PASS_PROVIDER_NAME } from '../../../shared/cline-pass-contracts.ts'
import { CODEARTS_PROVIDER_NAME } from '../../../shared/codearts-contracts.ts'
import { OPENCODE_GO_PROVIDER_NAME } from '../../../shared/opencode-go-contracts.ts'
import { OPENCODE_ZEN_PROVIDER_NAME } from '../../../shared/opencode-zen-contracts.ts'
import { OPENDESIGN_PROVIDER_NAME } from '../../../shared/opendesign-contracts.ts'
import { QIANFAN_TOKEN_PLAN_PROVIDER_NAME } from '../../../shared/qianfan-token-plan-contracts.ts'
import { QIANWEN_TOKEN_PLAN_PROVIDER_NAME } from '../../../shared/qianwen-token-plan-contracts.ts'
import { QODER_PROVIDER_NAME } from '../../../shared/qoder-contracts.ts'
import { RELAYONE_PROVIDER_NAME } from '../../../shared/relayone-contracts.ts'
import { SUB2API_PROVIDER_NAME } from '../../../shared/sub2api-contracts.ts'
import { TENCENT_TOKENHUB_PROVIDER_NAME } from '../../../shared/tencent-tokenhub-contracts.ts'
import { VOLCENGINE_ARK_PROVIDER_NAME } from '../../../shared/volcengine-ark-contracts.ts'
import { PROVIDER_NAME as COMMAND_CODE_PROVIDER_NAME } from '../../providers/command-code/types.ts'
import { PROVIDER_NAME as MINIMAX_CODE_PROVIDER_NAME } from '../../providers/minimax-code/types.ts'
import { PROVIDER_NAME as WORKBUDDY_PROVIDER_NAME } from '../../providers/workbuddy/types.ts'
import { isLegacyReasoningSeedModel, reasoningSeedProviderSupported, reasoningSeedSupport } from './reasoning-seed.ts'

/**
 * 本插件自有、能承载示范的线路注册名。线路关闭后不再出现在 LLM 注册表里，
 * 设置页仍需用它显示已保存路线属于哪个供应商。
 */
export const REASONING_SEED_KNOWN_PROVIDER_NAMES: Readonly<Record<string, string>> = {
  'cline-pass': CLINE_PASS_PROVIDER_NAME,
  opendesign: OPENDESIGN_PROVIDER_NAME,
  'volcengine-ark': VOLCENGINE_ARK_PROVIDER_NAME,
  'tencent-tokenhub': TENCENT_TOKENHUB_PROVIDER_NAME,
  'qianfan-token-plan': QIANFAN_TOKEN_PLAN_PROVIDER_NAME,
  'alibaba-token-plan': ALIBABA_TOKEN_PLAN_PROVIDER_NAME,
  'qianwen-token-plan': QIANWEN_TOKEN_PLAN_PROVIDER_NAME,
  qoder: QODER_PROVIDER_NAME,
  'minimax-code': MINIMAX_CODE_PROVIDER_NAME,
  'opencode-zen': OPENCODE_ZEN_PROVIDER_NAME,
  'opencode-go': OPENCODE_GO_PROVIDER_NAME,
  relayone: RELAYONE_PROVIDER_NAME,
  'command-code': COMMAND_CODE_PROVIDER_NAME,
  sub2api: SUB2API_PROVIDER_NAME,
  codearts: CODEARTS_PROVIDER_NAME,
  'workbuddy-subscription': WORKBUDDY_PROVIDER_NAME,
}

export interface ReasoningSeedCatalogReader {
  listProviders(): readonly { id?: unknown; name?: unknown }[]
  listModels(provider: string): Promise<readonly { id?: unknown; name?: unknown }[]>
  /** 目录已立即返回旧快照、但后台刷新仍未完成。 */
  pending?(provider: string): boolean
}

export interface ReasoningSeedCatalogOptions {
  readonly allowProvider?: (provider: string) => boolean | undefined
  /** 单次目录请求最多等待多久；超时线路留给后台与后续请求补齐。 */
  readonly timeoutMs?: number
}

export interface ReasoningSeedCatalogResult {
  readonly routes: readonly ReasoningSeedRouteOption[]
  readonly failures: readonly string[]
  /** 仍在后台读取、下一次请求可继续等待的供应商。 */
  readonly pending: readonly string[]
  /** 能承载示范的供应商及其当前状态，包含已关闭的自有线路。 */
  readonly providers: readonly ReasoningSeedProviderInfo[]
}

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
} satisfies OutgoingHttpHeaders

/** 目录接口的响应预算；避免一个远程目录拖住整个设置页请求。 */
export const REASONING_SEED_ROUTE_BUDGET_MS = 250

/** 模型目录缓存寿命；供应商拓扑或设置变化会立即失效。 */
export const REASONING_SEED_CATALOG_TTL_MS = 5 * 60_000

/** 悬挂读取多久后允许重试；避免一次永不正常结束的调用永久阻塞目录。 */
export const REASONING_SEED_CATALOG_IN_FLIGHT_TTL_MS = 15_000

/** 每个供应商最多保留一个被替换的悬挂读取，防止永久挂起时后台请求无界累积。 */
export const REASONING_SEED_CATALOG_MAX_ABANDONED_READS = 1

type CatalogModels = readonly { id?: unknown; name?: unknown }[]
type CatalogRead =
  | { readonly status: 'ready'; readonly models: CatalogModels }
  | { readonly status: 'pending' }

async function readCatalogModels(
  reader: ReasoningSeedCatalogReader,
  provider: string,
  timeoutMs: number | undefined,
): Promise<CatalogRead> {
  const request = Promise.resolve().then(() => reader.listModels(provider))
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return { status: 'ready', models: await request }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<CatalogRead>((resolve) => {
    timer = setTimeout(() => { resolve({ status: 'pending' }) }, timeoutMs)
  })
  try {
    return await Promise.race([
      request.then((models): CatalogRead => ({ status: 'ready', models })),
      timeout,
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function listReasoningSeedRoutes(
  reader: ReasoningSeedCatalogReader,
  options: ReasoningSeedCatalogOptions = {},
): Promise<ReasoningSeedCatalogResult> {
  const providers = reader.listProviders()
  const groups = await Promise.all(providers.map(async (provider): Promise<{
    routes: ReasoningSeedRouteOption[]
    failure?: string
    pending?: string
    info?: ReasoningSeedProviderInfo
  }> => {
    const id = typeof provider.id === 'string' ? provider.id.trim() : ''
    if (id === '' || !reasoningSeedProviderSupported(id)) return { routes: [] }
    const providerName = typeof provider.name === 'string' && provider.name.trim() !== ''
      ? provider.name.trim()
      : REASONING_SEED_KNOWN_PROVIDER_NAMES[id] ?? id
    const info = (state: ReasoningSeedProviderState): ReasoningSeedProviderInfo => ({ id, name: providerName, state })
    try {
      if (options.allowProvider !== undefined && options.allowProvider(id) !== true) return { routes: [], info: info('blocked') }
    } catch {
      return { routes: [], info: info('blocked') }
    }
    let models: readonly { id?: unknown; name?: unknown }[]
    try {
      const read = await readCatalogModels(reader, id, options.timeoutMs)
      if (read.status === 'pending') return { routes: [], pending: id, info: info('pending') }
      models = read.models
    } catch {
      return { routes: [], failure: id, info: info('failed') }
    }
    const refreshing = reader.pending?.(id) === true
    const seen = new Set<string>()
    const routes: ReasoningSeedRouteOption[] = []
    for (const model of models) {
      const modelId = typeof model.id === 'string' ? model.id.trim() : ''
      if (modelId === '' || seen.has(modelId)) continue
      const support = reasoningSeedSupport(id, modelId)
      if (support === undefined) continue
      seen.add(modelId)
      const modelName = typeof model.name === 'string' && model.name.trim() !== '' ? model.name.trim() : modelId
      routes.push({
        provider: id,
        providerName,
        model: modelId,
        modelName,
        ...(support.family === undefined ? {} : { family: support.family }),
        legacyDefault: support.family !== undefined && isLegacyReasoningSeedModel(support.family),
      })
    }
    return refreshing
      ? { routes, pending: id, info: info('pending') }
      : { routes, info: info('ready') }
  }))
  const listed = groups.flatMap((group) => group.info === undefined ? [] : [group.info])
  const registered = new Set(listed.map((info) => info.id))
  const disabled = Object.entries(REASONING_SEED_KNOWN_PROVIDER_NAMES)
    .filter(([id]) => !registered.has(id))
    .map(([id, name]): ReasoningSeedProviderInfo => ({ id, name, state: 'disabled' }))
  return {
    routes: groups.flatMap((group) => group.routes),
    failures: groups.flatMap((group) => group.failure === undefined ? [] : [group.failure]),
    pending: groups.flatMap((group) => group.pending === undefined ? [] : [group.pending]),
    providers: [...listed, ...disabled],
  }
}

export interface ReasoningSeedCatalogCache {
  readonly reader: ReasoningSeedCatalogReader
  invalidate(): void
}

export interface ReasoningSeedCatalogCacheOptions {
  readonly ttlMs?: number
  readonly inFlightTtlMs?: number
}

/**
 * 缓存成功的模型目录并合并并发读取；过期快照立即返回并后台刷新，失效后的旧请求
 * 不能回填新目录。悬挂读取超过期限后可重试，恢复后不会继续复用旧 Promise。
 */
export function cacheReasoningSeedCatalog(
  reader: ReasoningSeedCatalogReader,
  options: ReasoningSeedCatalogCacheOptions = {},
): ReasoningSeedCatalogCache {
  const ttlMs = Math.max(0, options.ttlMs ?? REASONING_SEED_CATALOG_TTL_MS)
  const inFlightTtlMs = Math.max(0, options.inFlightTtlMs ?? REASONING_SEED_CATALOG_IN_FLIGHT_TTL_MS)
  const cached = new Map<string, { models: CatalogModels; expiresAt: number; retryAt: number }>()
  const inFlight = new Map<string, { generation: number; promise: Promise<CatalogModels>; startedAt: number }>()
  const abandoned = new Map<string, Set<Promise<CatalogModels>>>()
  let generation = 0
  const abandon = (provider: string, promise: Promise<CatalogModels>): void => {
    const pending = abandoned.get(provider) ?? new Set<Promise<CatalogModels>>()
    pending.add(promise)
    abandoned.set(provider, pending)
  }
  const canRetry = (provider: string): boolean =>
    (abandoned.get(provider)?.size ?? 0) < REASONING_SEED_CATALOG_MAX_ABANDONED_READS
  const startRefresh = (provider: string): Promise<CatalogModels> => {
    const startedAt = generation
    const promise = Promise.resolve()
      .then(() => reader.listModels(provider))
      .then((models) => {
        if (startedAt === generation && inFlight.get(provider)?.promise === promise) {
          cached.set(provider, { models, expiresAt: Date.now() + ttlMs, retryAt: 0 })
        }
        return models
      })
      .catch((error: unknown) => {
        if (startedAt === generation && inFlight.get(provider)?.promise === promise) {
          const entry = cached.get(provider)
          if (entry !== undefined) entry.retryAt = Date.now() + inFlightTtlMs
        }
        throw error
      })
      .finally(() => {
        if (inFlight.get(provider)?.promise === promise) {
          inFlight.delete(provider)
          return
        }
        const pending = abandoned.get(provider)
        if (pending?.delete(promise) === true && pending.size === 0) abandoned.delete(provider)
      })
    inFlight.set(provider, { generation: startedAt, promise, startedAt: Date.now() })
    return promise
  }
  const listModels = (provider: string): Promise<CatalogModels> => {
    const now = Date.now()
    const entry = cached.get(provider)
    if (entry !== undefined && entry.expiresAt > now) return Promise.resolve(entry.models)
    const active = inFlight.get(provider)
    const sameGeneration = active?.generation === generation
    const activeCurrent = sameGeneration === true && now - active.startedAt < inFlightTtlMs
    if (entry !== undefined) {
      if (active !== undefined && sameGeneration !== true) {
        abandon(provider, active.promise)
        void startRefresh(provider).catch(() => undefined)
      } else if (active !== undefined && !activeCurrent) {
        if (canRetry(provider)) {
          abandon(provider, active.promise)
          void startRefresh(provider).catch(() => undefined)
        }
      } else if (entry.retryAt <= now) {
        void startRefresh(provider).catch(() => undefined)
      }
      return Promise.resolve(entry.models)
    }
    if (activeCurrent) return active.promise
    if (active !== undefined) {
      if (sameGeneration !== true || canRetry(provider)) {
        abandon(provider, active.promise)
        return startRefresh(provider)
      }
      return active.promise
    }
    return startRefresh(provider)
  }
  return {
    reader: {
      listProviders: () => reader.listProviders(),
      listModels,
      pending: (provider) => {
        const active = inFlight.get(provider)
        if (active?.generation !== generation) return false
        if (Date.now() - active.startedAt < inFlightTtlMs) return true
        return !canRetry(provider)
      },
    },
    invalidate: () => {
      generation += 1
      cached.clear()
    },
  }
}

/** 注册 `GET /api/dsh-chatgpt-subscription/reasoning-seed/routes`。 */
export function makeReasoningSeedRoutesRoute(
  reader: ReasoningSeedCatalogReader,
  options: ReasoningSeedCatalogOptions = {},
): WebRoute {
  return {
    kind: 'exact',
    path: REASONING_SEED_ROUTES_PATH,
    handler: async (_request: IncomingMessage, response: ServerResponse): Promise<void> => {
      try {
        const result = await listReasoningSeedRoutes(reader, options)
        response.writeHead(200, JSON_HEADERS)
        response.end(JSON.stringify({
          ok: true,
          routes: result.routes,
          failures: result.failures,
          pending: result.pending,
          providers: result.providers,
        }))
      } catch {
        response.writeHead(503, JSON_HEADERS)
        response.end(JSON.stringify({ ok: false, routes: [] }))
      }
    },
  }
}
