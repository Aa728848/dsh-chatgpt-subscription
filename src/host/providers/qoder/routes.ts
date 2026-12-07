
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { t } from '../../common/i18n/index.ts'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import { QuotaRefresh } from '../../common/quota-refresh.ts'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import { listQoderCampaigns, qoderCheckinCampaignDto } from './checkin.ts'
import { QoderCheckinAlreadyAttemptedError, QoderCheckinAutoClaimService } from './checkin-auto.ts'
import { currentQoderQueuePosition } from './queue-state.ts'
import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import {
  QODER_PROVIDER_ID,
  QODER_ROUTE_PREFIX,
  isQoderReasoningEffort,
  isQoderRegion,
  type QoderAccountSummaryDto,
  type QoderAdoptResultDto,
  type QoderCacheStatsDto,
  type QoderCheckinListDto,
  type QoderConnectionDto,
  type QoderQuotaSnapshotDto,
  type QoderRegion,
  type QoderStatusDto,
} from '../../../shared/qoder-contracts.ts'
import {
  cachedQoderModelCatalog,
  convergeQoderSelection,
  readQoderCacheStats,
} from './adapter.ts'
import { adoptQoderSignIn, type QoderAdoptedCredential } from './adopt.ts'
import {
  qoderPoolStatus,
  type QoderAccountPool,
} from './account-pool.ts'
import {
  loadQoderModelCatalog,
  loadQoderQuota,
  qoderCatalogFingerprint,
  qoderCatalogIsLive,
  qoderCatalogNeedsRefresh,
  qoderCosyIdentityOf,
  qoderModelListUrl,
  warmQoderModelCatalog,
  type QoderUpstreamCredential,
} from './client.ts'
import { buildQoderCosyHeaders } from './cosy.ts'
import { isQoderSotaModelEntry, qoderSotaRemaining } from './sota.ts'
import {
  catalogModelOptions,
  parseQoderModelListing,
  type QoderModelEntry,
} from './model-catalog.ts'
import {
  beginQoderLogin,
  getQoderLoginStatus,
  qoderCredentialsFromPat,
  resetQoderLogin,
} from './oauth.ts'
import {
  QoderCredentialStore,
  QoderModelSettingsStore,
  type QoderCredentials,
  type QoderModelSettings,
  type QoderPreferenceStore,
  type QoderSettingsPatch,
} from './token-store.ts'
import { DISCOVERY_TIMEOUT_MS, PROVIDER_NAME, regionSupportsDeviceLogin } from './types.ts'

const MAX_BODY_BYTES = 64 * 1024

/**
 * 启动预热之后盯「后台刷新有没有换掉目录」的时间上限。
 *
 * 只影响一次事件**什么时候**发出，不影响任何请求：没有变化时它一次都不会发，
 * 有变化时它让已经在跑的选择器重读一份新的目录。上游打不回来时到点就放弃，
 * 预热本身早已返回（预热从不等待网络）。
 */
const QODER_CATALOG_OBSERVE_MS = DISCOVERY_TIMEOUT_MS + 5_000
/** 上面那个等待的轮询间隔：目录刷新落地没有可订阅的完成信号，只能轻轮询。 */
const QODER_CATALOG_OBSERVE_POLL_MS = 100
/** SOTA 额度后台补检；请求路径仍会在发送前强制重读选中账号。 */
const QODER_SOTA_REFRESH_INTERVAL_MS = 5 * 60 * 1000

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(body))
}

function sendMethodNotAllowed(response: ServerResponse): void {
  sendJson(response, 405, { ok: false, error: 'Method Not Allowed' })
}

function sendCrossOrigin(response: ServerResponse): void {
  sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function readRequestJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    request.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      try {
        resolve(raw === '' ? {} : JSON.parse(raw) as Record<string, unknown>)
      } catch (error) {
        reject(error instanceof Error ? error : new Error('Malformed JSON request'))
      }
    })
    request.on('error', reject)
  })
}

export function qoderSubPathOf(requestUrl: string): string {
  const pathname = new URL(requestUrl || '/', 'http://dsh.local').pathname
  if (pathname === QODER_ROUTE_PREFIX) return ''
  if (pathname.startsWith(QODER_ROUTE_PREFIX + '/')) {
    return pathname.slice(QODER_ROUTE_PREFIX.length + 1)
  }
  return pathname.replace(/^\/+/, '')
}

function readOption<T>(value: T | (() => T) | undefined, fallback: T): T {
  return typeof value === 'function' ? (value as () => T)() : value ?? fallback
}

/**
 * 设置来源：register 后端与文件后端形状不同，这里收敛成一个（与 step-code 同形）。
 */
export interface QoderSettingsSource {
  /** 设置存储完成预热；旧调用方没有这个接缝时按已就绪处理。 */
  ready?(): Promise<void>
  status(): QoderModelSettings | Promise<QoderModelSettings>
  update(patch: QoderSettingsPatch): Promise<QoderModelSettings>
}

function registeredSettingsSource(preferences: QoderPreferenceStore): QoderSettingsSource {
  return {
    ready: () => preferences.ready(),
    status: () => preferences.status(),
    update: (patch) => preferences.update(patch),
  }
}

function fileSettingsSource(store: QoderModelSettingsStore): QoderSettingsSource {
  return {
    ready: async () => { await store.read() },
    status: () => store.read(),
    update: (patch) => store.updateSettings(patch),
  }
}

/** 设置来源：register 后端优先，没有就落回凭据旁边的 JSON 文件。 */
export function qoderSettingsSource(
  preferences: QoderPreferenceStore | undefined,
  fallback: QoderModelSettingsStore,
): QoderSettingsSource {
  return preferences === undefined ? fileSettingsSource(fallback) : registeredSettingsSource(preferences)
}

export interface QoderRouteOptions {
  fetchFn?: typeof fetch
  serving?: boolean | (() => boolean)
  conflict?: string | null | (() => string | null)
  accountPool?: QoderAccountPool
  /** 环境变量读取处；缺省 process.env，且**调用时**读取。 */
  env?: NodeJS.ProcessEnv
  /** 自动领取补检间隔；只给测试缩短周期，生产使用默认值。 */
  checkinAutoClaimIntervalMs?: number
  /** SOTA 额度补检间隔；只给测试缩短周期。 */
  sotaRefreshIntervalMs?: number
}

/** 号池凭据 → 上游面认得的切片（client.ts 的结构化超集的反向）。 */
function upstreamCredentialOf(credentials: {
  accessToken: string
  region: QoderRegion
  uid: string | null
  email: string | null
  accountName: string | null
  organizationId: string | null
  organizationTags: string[]
  dataPolicyAgreed: boolean
}): QoderUpstreamCredential {
  return {
    accessToken: credentials.accessToken,
    region: credentials.region,
    uid: credentials.uid,
    email: credentials.email,
    accountName: credentials.accountName,
    organizationId: credentials.organizationId,
    organizationTags: credentials.organizationTags,
    dataPolicyAgreed: credentials.dataPolicyAgreed,
  }
}

export interface QoderPoolSlice {
  accounts: QoderAccountSummaryDto[]
  rotationStrategy: AccountRotationStrategy
  activeAccountId?: string
}

export interface QoderStatusSources {
  options: QoderRouteOptions
  settings: QoderSettingsSource
  region: QoderRegion
  /** 号池切片：唯一装配它的地方是 account-pool 的 qoderPoolStatusSlice（这里只收紧形状）。 */
  pool: QoderPoolSlice
  account: QoderAccountSummaryDto | null
  catalog: readonly QoderModelEntry[]
  quota: QoderQuotaSnapshotDto | null
  quotaRefreshing: boolean
  catalogRefreshing: boolean
  quotaError: string | null
  cacheStats: QoderCacheStatsDto | undefined
}

/**
 * 组装 \`QoderStatusDto\`。
 *
 * 号池读不出来不能带倒整张卡：连接那一半仍然值得渲染，只是账号列表是空的。
 */
export async function getQoderStatus(sources: QoderStatusSources): Promise<QoderStatusDto> {
  const { options, settings } = sources
  const settingsValue = await settings.status()
  const quota = sources.quota
  const cacheStats = sources.cacheStats
  const accountCount = sources.pool.accounts.length
  // 勾选标记与适配器的过滤读**同一份**收敛结果（adapter.ts 的 convergeQoderSelection）：
  // 残留 id 在这里也不该再被算成「可用」，否则卡片会说「已选 3 / 2」而选择器里只有两个模型。
  // 而且必须与适配器**同一条规则**：兜底表阶段不按白名单筛。否则冷启动时卡片会显示
  // 「一个都没勾」（白名单是实时目录的词汇，筛兜底表必然收敛成空），而选择器里却是全部
  const enabledModelIds = convergeQoderSelection(
    settingsValue.enabledModelIds,
    qoderCatalogIsLive(sources.region),
    sources.catalog,
  )
  return {
    ...sources.pool,
    enabled: settingsValue.enabled !== false,
    checkinEnabled: settingsValue.checkinEnabled === true,
    checkinAutoClaim: settingsValue.checkinAutoClaim === true,
    sotaModelsRequireCredits: settingsValue.sotaModelsRequireCredits === true,
    // 「有没有凭据」以号池为准：池是路由与轮转的权威。
    authenticated: accountCount > 0,
    hasCredentials: sources.account !== null || accountCount > 0,
    providerId: QODER_PROVIDER_ID,
    storagePath: options.accountPool?.path() ?? '',
    region: sources.region,
    account: sources.account,
    quota,
    lastFetchedAt: quota === null ? null : quota.fetchedAt,
    quotaRefreshing: sources.quotaRefreshing,
    catalogRefreshing: sources.catalogRefreshing,
    quotaError: sources.quotaError,
    // 排队位置是瞬时事实：过期或成功过一次对话后就不再报告（queue-state.ts）。
    queue: currentQoderQueuePosition() ?? null,
    models: catalogModelOptions(sources.catalog, {
      enabledModelIds,
      contextWindowOverrides: settingsValue.contextWindowOverrides,
    }),
    enabledModelIds,
    contextWindowOverrides: settingsValue.contextWindowOverrides,
    defaultReasoningEffort: settingsValue.defaultReasoningEffort,
    // 登录流程的公开状态（凭据不出这一层）。
    login: getQoderLoginStatus(),
    // 「还没有样本」与「样本全是 0」必须能被区分，所以缺失就是缺失。
    ...(cacheStats === undefined ? {} : { cacheStats }),
    serving: readOption(options.serving, true),
    conflict: readOption(options.conflict, null),
  }
}

/** 请求体 → 设置补丁。自由输入的字段逐个校验，认不出的取值直接丢掉而不是猜。 */
function patchFromBody(body: Record<string, unknown>): QoderSettingsPatch {
  const patch: QoderSettingsPatch = {}
  if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
  if (body.enabledModelIds === null) {
    patch.enabledModelIds = null
  } else if (Array.isArray(body.enabledModelIds)) {
    patch.enabledModelIds = body.enabledModelIds.filter((id): id is string => typeof id === 'string')
  }
  if (typeof body.contextWindowOverrides === 'object' && body.contextWindowOverrides !== null) {
    const overrides: ContextWindowOverridePatch = {}
    for (const [key, raw] of Object.entries(body.contextWindowOverrides as Record<string, unknown>)) {
      // null 是卡片的「恢复目录默认」，必须活过归一化才能让存储删掉恰好那个键。
      if (raw === null) overrides[key] = null
      else if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) overrides[key] = Math.floor(raw)
    }
    patch.contextWindowOverrides = overrides
  }
  if (body.defaultReasoningEffort !== undefined) {
    const effort = body.defaultReasoningEffort
    if (effort === null || isQoderReasoningEffort(effort)) patch.defaultReasoningEffort = effort
  }
  if (body.selectedAccountId !== undefined) {
    patch.selectedAccountId = typeof body.selectedAccountId === 'string' ? body.selectedAccountId : null
  }
  if (typeof body.checkinEnabled === 'boolean') patch.checkinEnabled = body.checkinEnabled
  if (typeof body.checkinAutoClaim === 'boolean') patch.checkinAutoClaim = body.checkinAutoClaim
  if (typeof body.sotaModelsRequireCredits === 'boolean') patch.sotaModelsRequireCredits = body.sotaModelsRequireCredits
  return patch
}

/**
 * 请求体里的区域。
 *
 * 认不出时回落全球区（它是唯一支持设备流的，且是卡片默认值），但**只对设备流成立**：
 * 设备流本来就只有全球区。PAT 粘贴的兜底不靠这一层——`qoderCredentialsFromPat`
 * 会把「区域猜错」这件事自己修好（见该函数的注释），所以这里不需要猜得更聪明。
 */
function regionFromBody(body: Record<string, unknown>): QoderRegion {
  return isQoderRegion(body.region) ? body.region : 'global'
}

/**
 * 注册本线路的路由。
 *
 * 本文件不持有凭据：账号的落盘与轮转在号池，凭据由号池镜像。
 * 设置的唯一写入点是 \`POST /settings\`。
 */
export function registerQoderRoutes(
  ctx: Context,
  settings: QoderSettingsSource,
  options: QoderRouteOptions = {},
): () => void {
  const fetchFn = options.fetchFn ?? fetch
  const accountPool = options.accountPool
  const checkinService = accountPool === undefined
    ? null
    : new QoderCheckinAutoClaimService({
      fetchFn,
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.checkinAutoClaimIntervalMs === undefined
        ? {}
        : { intervalMs: options.checkinAutoClaimIntervalMs }),
      ready: () => settings.ready?.() ?? Promise.resolve(),
      settings: async () => {
        const value = await settings.status()
        return {
          checkinEnabled: value.checkinEnabled === true,
          checkinAutoClaim: value.checkinAutoClaim === true,
        }
      },
      target: () => accountPool.getQuotaReadTarget(fetchFn),
      targets: () => accountPool.getCheckinTargets(fetchFn),
      ...(ctx.logger === undefined ? {} : { logger: ctx.logger }),
    })
  checkinService?.start()
  const quotaRefresh = new QuotaRefresh()
    /**
     * 分开建而不是复用同一个实例：两者在飞的时机不同（额度 TTL 2 分钟、目录 TTL
     * 30 分钟），共用一个 pending 会让「目录正在拉」把一次该发生的额度刷新挡掉。
     */
  const catalogRefresh = new QuotaRefresh()
  const sotaRefresh = new QuotaRefresh()

  /** 上一次成功读到、属于当前账号的额度快照（纯内存）。 */
  let quotaSnapshot: QoderQuotaSnapshotDto | null = null
  /**
   * 上一次额度读失败的原因；读到快照时清空。
   *
   * 必须记下来而不是丢掉：额度是**非公开接口**，\`loadQoderQuota\` 的失败以返回值呈现
   * （不抛），所以 \`quotaRefresh.lastError()\` 看不到它。
   */
  let quotaError: string | null = null

  /**
   * 没有号池时使用的那份单凭据存储（无头 host 与测试的形态）。
   *
   * 生产路径上它**不写**：号池才是路由与轮转的权威。
   */
  const singleCredentialStore = new QoderCredentialStore()

  /** 最近一次全池扫描中仍有可用 SOTA 积分的区域；null = 尚未扫描。 */
  let sotaRegions: Set<QoderRegion> | null = null
  let disposed = false

  const refreshSotaAvailability = async (force: boolean): Promise<void> => {
    if (!(await settings.status()).sotaModelsRequireCredits) {
      sotaRegions = null
      return
    }
    const regions = new Set<QoderRegion>()
    if (accountPool !== undefined) {
      const ids = new Set(await accountPool.sotaAccountIds({
        fetchFn,
        force,
        ...(options.env === undefined ? {} : { env: options.env }),
      }))
      const data = await accountPool.read()
      for (const account of data.accounts) {
        if (ids.has(account.id)) regions.add(account.region)
      }
    } else {
      const stored = await singleCredentialStore.read()
      if (stored !== null) {
        const read = await loadQoderQuota(upstreamCredentialOf(stored), {
          fetchFn,
          force,
          cacheKey: stored.uid ?? stored.accessToken,
          ...(options.env === undefined ? {} : { env: options.env }),
        })
        if (read.ok && qoderSotaRemaining(read.snapshot) > 0) regions.add(stored.region)
      }
    }
    const fingerprint = [...regions].sort().join('|')
    const previous = sotaRegions === null ? null : [...sotaRegions].sort().join('|')
    if (fingerprint === previous) return
    sotaRegions = regions
    if (disposed) return
    ctx.emit?.('llm/adapters-updated')
  }

  void settings.ready?.().catch(() => undefined)
    .then(() => sotaRefresh.start(() => refreshSotaAvailability(false)))
  const sotaTimer = setInterval(() => {
    sotaRefresh.start(() => refreshSotaAvailability(true))
  }, options.sotaRefreshIntervalMs !== undefined && options.sotaRefreshIntervalMs > 0
    ? options.sotaRefreshIntervalMs
    : QODER_SOTA_REFRESH_INTERVAL_MS)
  const unrefSotaTimer = (sotaTimer as { unref?: () => void }).unref
  unrefSotaTimer?.call(sotaTimer)

  /**
   * 三种凭据来源各自落库：有池时进池，没有池时落到单凭据存储（无头 host 与测试的形态）。
   * 三个入口刻意分开而不是收成一个带参数的函数（与 step-code 同一条理由）。
   */
  const saveLoginCredential = async (credentials: QoderCredentials): Promise<void> => {
    if (accountPool !== undefined) {
      await accountPool.addAccount(credentials)
      return
    }
    await singleCredentialStore.write(credentials)
  }

  const saveAdoptedCredential = async (adopted: QoderAdoptedCredential): Promise<void> => {
    if (accountPool !== undefined) {
      await accountPool.addAdoptedCredential(adopted)
      return
    }
    await singleCredentialStore.write(adopted.credentials)
  }

  /**
   * 一次额度读：账号来自号池（与一次模型请求同一个账号），额度用账号自己的
   * job token 读（本线路**没有**第二张凭据——与 step-code 的 devcenter 不同）。
   */
  const refreshQuota = async (force: boolean): Promise<void> => {
    quotaError = null
    if (accountPool === undefined) return
    let target: Awaited<ReturnType<QoderAccountPool['getQuotaReadTarget']>> | null = null
    try {
      target = await accountPool.getQuotaReadTarget(fetchFn)
    } catch (error) {
      quotaError = messageOf(error)
      return
    }
    const read = await loadQoderQuota(upstreamCredentialOf(target.credentials), {
      fetchFn,
      force,
      // 快照记在**号池账号**名下：额度跟着账号走，账号卡才能画出自己那一行的进度。
      cacheKey: target.accountId,
      ...(options.env === undefined ? {} : { env: options.env }),
    })
    if (read.ok) {
      // 只有读到新的快照才替换：一次失败的读**不**抹掉上一次成功读到的数字。
      quotaSnapshot = read.snapshot
    } else {
      quotaError = read.error
    }
  }

    /**
   * 一次目录读：凭据来自号池，目录按区域缓存（client.ts 的注释即此意）。
   *
   * `force` 只有用户按下「刷新目录」时才为 true：那是一个显式请求，必须真的
   * 重取。自动路径一律传 false，让 `loadQoderModelCatalog` 的 TTL 与 in-flight
   * 去重生效——否则「每次打开设置页」就等于「每次打一次上游」，而这张卡片本来
   */
  const refreshCatalog = async (force: boolean): Promise<boolean> => {
    if (accountPool === undefined) return false
    const target = await accountPool.getQuotaReadTarget(fetchFn).catch(() => null)
    if (target === null) return false
    const region = target.credentials.region
    // 刷新**之前**那一份的指纹：只有内容真的换了才算「目录变了」。口径在 client.ts
    // 的 {@link qoderCatalogFingerprint} 里只有一处（启动预热也读它）。
    const before = qoderCatalogFingerprint(region)
    await loadQoderModelCatalog(upstreamCredentialOf(target.credentials), {
      fetchFn,
      force,
      ...(options.env === undefined ? {} : { env: options.env }),
    }).catch(() => undefined)
    return qoderCatalogFingerprint(region) !== before
  }

  /**
   * 一次目录刷新的完整副作用：读目录，真的换了就通知 DSH 重建模型选择器。
   *
   * 事件只能在这里发（目录真的换掉之后），不能放在 `POST /catalog/refresh` 的应答
   * 路径上无条件发：应答背后那次自动刷新走的也是这条路径，而它每 60 秒轮询都会被
   * 考虑一次——无条件发就等于让选择器每拍重读一次目录。
   */
  const refreshCatalogAndAnnounce = async (force: boolean): Promise<boolean> => {
    const changed = await refreshCatalog(force)
    if (changed) ctx.emit?.('llm/adapters-updated')
    return changed
  }

    /**
   * 这个部署当前要不要在应答背后顺手拉一次目录。
   *
   * 三个条件缺一不可：有号池（没有号池就没有刷新入口，`refreshCatalog` 会直接
   * 返回）、池里有账号（没有账号时上游一定会拒，白打一次）、以及缓存确实空/过期
   * （判定留在 client.ts 的 {@link qoderCatalogNeedsRefresh}，口径只有一处）。
   */
  const catalogNeedsRefresh = (pool: QoderPoolSlice, region: QoderRegion): boolean => {
    if (accountPool === undefined || pool.accounts.length === 0) return false
    return qoderCatalogNeedsRefresh(region)
  }

  const pickAccount = (pool: QoderPoolSlice): QoderAccountSummaryDto | null => {
    const accounts = pool.accounts
    const id = pool.activeAccountId
      ?? accounts.find((account) => account.isPrimary)?.id
      ?? accounts[0]?.id
    return accounts.find((account) => account.id === id) ?? null
  }

  const poolSlice = async (): Promise<QoderPoolSlice> => {
    const status = await qoderPoolStatus(accountPool)
    return {
      accounts: status.accounts,
      rotationStrategy: status.rotationStrategy,
      ...(status.activeAccountId === undefined ? {} : { activeAccountId: status.activeAccountId }),
    }
  }

    /**
   * 组装一次状态，并顺带回答「这一次应答背后该不该拉目录」。
   *
   * 两件事刻意由同一次读决定：判定要用的号池切片与区域只有这里面有，分开再算
   * 一遍就是两次读池，而两次之间池可以变（删账号、换 active），结论就可能与
   * 这一次应答对不上。返回值而不是靠闭包变量，是因为中间隔着 await，闭包变量
   */
  const readStatusWithCatalogDecision = async (): Promise<{
    status: QoderStatusDto
    catalogWanted: boolean
  }> => {
    const pool = await poolSlice()
    const account = pickAccount(pool)
    const region = account?.region ?? 'global'
    const settingsValue = await settings.status()
    const catalog = cachedQoderModelCatalog(region)
    const visibleCatalog = settingsValue.sotaModelsRequireCredits && sotaRegions?.has(region) !== true
      ? catalog.filter((model) => !isQoderSotaModelEntry(model))
      : catalog
    // 在读 catalog **之前**判定：cachedQoderModelCatalog 在缓存为空时会回落
    const catalogWanted = catalogNeedsRefresh(pool, region)
    const status = await getQoderStatus({
      options: accountPool === undefined ? { ...options, accountPool: undefined } : options,
      settings,
      region,
      pool,
      account,
      catalog: visibleCatalog,
      quota: quotaSnapshot,
      quotaRefreshing: quotaRefresh.refreshing,
      // 兜底行马上会被真实目录顶掉，该排一次补读。真正的启动在应答之后。
      catalogRefreshing: catalogRefresh.refreshing || (catalogWanted && accountPool !== undefined),
      // 池里没有账号时不存在「额度读失败」这回事：探活会先报「号池中没有账号」。
      quotaError: pool.accounts.length === 0 ? null : quotaError,
      cacheStats: readQoderCacheStats(),
    })
    return { status, catalogWanted }
  }

  const readStatus = async (): Promise<QoderStatusDto> => (await readStatusWithCatalogDecision()).status

  /**
   * 登录完成后把凭据收进池，并顺手同步一次目录。
   *
   * 目录刷新是尽力而为：模型目录拿不到时选择器走随包兜底表，所以它没有资格
   * 把一次成功的登录变成一次失败的登录。
   */
  const onLoginComplete = async (credentials: QoderCredentials): Promise<void> => {
    await saveLoginCredential(credentials)
    // 登录之后目录一定换了一批（之前可能还是另一把凭据的、或者根本是兜底表），
    // 真的换了就通知选择器重读——否则用户登录完还得手动刷新一次页面才看到模型。
    await refreshCatalogAndAnnounce(true)
  }

  const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const path = qoderSubPathOf(request.url ?? '/')
    const method = request.method ?? 'GET'

    try {
      if (path === '' || path === 'status') {
        if (method !== 'GET') return sendMethodNotAllowed(response)
        // 配额刷新跑在应答**背后**：await 进来会把上游超时放进每一次轮询。
        // 没有快照可渲染时例外，那一次读必须等。
        if (options.fetchFn !== undefined && accountPool !== undefined) {
          if (quotaSnapshot === null) await quotaRefresh.run(() => refreshQuota(false))
          else quotaRefresh.start(() => refreshQuota(false))
        }
        sotaRefresh.start(() => refreshSotaAvailability(false))
        // 状态先组装（目录此时读的是缓存/兜底表），应答再发出去，目录的刷新
        // - await 进来等于把上游目录接口的超时塞进每一次 60 秒轮询，而打开设置页
        //   的人要的是「马上看到一张卡」；目录取不到时选择器本来就有随包兜底表，
        // - 用 `refreshCatalog(false)` 而不是 `force: true`：force 会跳过缓存与
        //   生效，绝大多数轮询因此根本不发请求（这一条由测试钉住）。
        const {
          status,
          catalogWanted,
        } = await readStatusWithCatalogDecision()
        if (catalogWanted && accountPool !== undefined) {
          catalogRefresh.start(() => refreshCatalogAndAnnounce(false))
        }
        return sendJson(response, 200, { ok: true, value: status })
      }

      if (path === 'checkin') {
        // 每日签到：上游只认 device token + 客户端身份，不需要 COSY 签名。
        // 两个动作都幂等性有限（claim 会真的发积分），所以 POST 走同源校验。
        if (!(await settings.status()).checkinEnabled) {
          if (method === 'GET') {
            return sendJson(response, 200, { ok: true, value: { enabled: false, campaigns: [] } })
          }
          return sendJson(response, 400, { ok: false, error: 'Check-in is disabled.' })
        }
        if (accountPool === undefined) {
          return sendJson(response, 400, { ok: false, error: 'Add an account first.' })
        }
        if (method === 'GET') {
          // 签到是**读**而不是调度：走额度读那个入口，它认当前/主账号并顺带刷新令牌。
          const target = await accountPool.getQuotaReadTarget(fetchFn).catch(() => null)
          if (target === null) return sendJson(response, 400, { ok: false, error: 'Sign in an account first.' })
          const campaigns = await listQoderCampaigns(target.credentials, {
            fetchFn,
            ...(options.env === undefined ? {} : { env: options.env }),
          })
          const value: QoderCheckinListDto = { enabled: true, campaigns: campaigns.map(qoderCheckinCampaignDto) }
          return sendJson(response, 200, { ok: true, value })
        }
        if (method !== 'POST') return sendMethodNotAllowed(response)
        if (!isSameOriginMutation(request)) return sendCrossOrigin(response)
        const body = await readRequestJson(request)
        const campaignId = typeof body.campaignId === 'string' ? body.campaignId : ''
        if (campaignId === '') return sendJson(response, 400, { ok: false, error: 'campaignId is required.' })
        // 与后台自动领取共用串行队列：用户点击和定时任务不能同时提交同一活动。
        if (checkinService === null) return sendJson(response, 400, { ok: false, error: 'Add an account first.' })
        let claimed
        try {
          claimed = await checkinService.claimManual(campaignId)
        } catch (error) {
          if (error instanceof QoderCheckinAlreadyAttemptedError) {
            return sendJson(response, 409, { ok: false, error: messageOf(error) })
          }
          throw error
        }
        return sendJson(response, 200, { ok: true, value: claimed })
      }

      if (path === 'settings') {
        if (method === 'GET') return sendJson(response, 200, { ok: true, value: await readStatus() })
        if (method !== 'POST') return sendMethodNotAllowed(response)
        if (!isSameOriginMutation(request)) return sendCrossOrigin(response)
        const patch = patchFromBody(await readRequestJson(request))
        // **本线路设置的唯一写入点**。先落盘再发事件。
        await settings.update(patch)
        if (patch.enabled !== undefined || patch.enabledModelIds !== undefined) {
          ctx.emit?.('llm/adapters-updated')
        }
        if (patch.sotaModelsRequireCredits !== undefined) {
          // 开关本身会立刻改变可见模型；开启后的首次全池扫描再按真实额度校正一次。
          ctx.emit?.('llm/adapters-updated')
          sotaRefresh.start(() => refreshSotaAvailability(true))
        }
        if (patch.checkinEnabled === true || patch.checkinAutoClaim === true) {
          void checkinService?.runAuto().catch(() => undefined)
        }
        return sendJson(response, 200, { ok: true, value: await readStatus() })
      }

      if (path === 'accounts') {
        if (method !== 'POST') return sendMethodNotAllowed(response)
        if (!isSameOriginMutation(request)) return sendCrossOrigin(response)
        if (accountPool === undefined) {
          return sendJson(response, 400, { ok: false, error: t('qo.poolNotInstalled') })
        }
        const body = await readRequestJson(request)
        const action = typeof body.action === 'string' ? body.action : ''
        if (action === 'strategy') {
          const strategy = body.strategy
          if (strategy !== 'sequential' && strategy !== 'round-robin' && strategy !== 'sticky') {
            return sendJson(response, 400, { ok: false, error: t('qo.unknownStrategy') })
          }
          await accountPool.setStrategy(strategy)
          return sendJson(response, 200, { ok: true, value: await readStatus() })
        }
        const accountId = typeof body.accountId === 'string' ? body.accountId : ''
        if (accountId === '') return sendJson(response, 400, { ok: false, error: 'accountId is required.' })
        switch (action) {
          case 'set-primary':
            await accountPool.setPrimary(accountId)
            break
          case 'clear-cooldown':
            await accountPool.clearCooldown(accountId)
            break
          case 'delete':
            await accountPool.deleteAccount(accountId)
            break
          case 'relogin':
            // 「重新登录」在 host 这一侧只能撤掉鉴权失败标记与冷却。
            await accountPool.clearAuthFailed(accountId)
            await accountPool.clearCooldown(accountId)
            break
          default:
            return sendJson(response, 400, { ok: false, error: t('qo.unknownAccountAction', { action }) })
        }
        return sendJson(response, 200, { ok: true, value: await readStatus() })
      }

      if (path === 'login/start') {
        if (method !== 'POST') return sendMethodNotAllowed(response)
        if (!isSameOriginMutation(request)) return sendCrossOrigin(response)
        const region = regionFromBody(await readRequestJson(request))
        const flow = await beginQoderLogin(region, {
          ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
          ...(options.env === undefined ? {} : { env: options.env }),
          onSave: onLoginComplete,
        })
        // **只应答 URL，host 不自行开浏览器**：授权页由设置卡片自己 window.open。
        return sendJson(response, 200, { ok: true, value: flow })
      }

      if (path === 'login/status') {
        if (method !== 'GET') return sendMethodNotAllowed(response)
        // 这条 GET 只读状态：oauth.ts 自己在后台轮询。
        return sendJson(response, 200, { ok: true, value: getQoderLoginStatus() })
      }

      if (path === 'login/cancel') {
        if (method !== 'POST') return sendMethodNotAllowed(response)
        if (!isSameOriginMutation(request)) return sendCrossOrigin(response)
        resetQoderLogin()
        return sendJson(response, 200, { ok: true, value: getQoderLoginStatus() })
      }

      if (path === 'login/manual') {
        if (method !== 'POST') return sendMethodNotAllowed(response)
        if (!isSameOriginMutation(request)) return sendCrossOrigin(response)
        const body = await readRequestJson(request)
        // 请求体带 PAT，刻意不在冻结契约里（冻结契约不含凭据请求体），由 host 自行解析。
        const token = typeof body.token === 'string' ? body.token : ''
        if (token.trim() === '') {
          return sendJson(response, 400, { ok: false, error: t('qo.pastePat') })
        }
        const region = regionFromBody(body)
        // 兑换失败是**用户可见的一句话**（PAT 被拒），所以它是 400 而不是 500。
        const credentials = await qoderCredentialsFromPat(token, region, {
          fetchFn,
          ...(options.env === undefined ? {} : { env: options.env }),
        }).catch((error: unknown) => ({ error: messageOf(error) }))
        if ('error' in credentials) {
          return sendJson(response, 400, { ok: false, error: credentials.error })
        }
        await saveLoginCredential(credentials)
        await refreshCatalogAndAnnounce(true)
        return sendJson(response, 200, { ok: true, value: await readStatus() })
      }

      if (path === 'adopt') {
        if (method !== 'POST') return sendMethodNotAllowed(response)
        if (!isSameOriginMutation(request)) return sendCrossOrigin(response)
        // adopt 永不抛（adopt.ts 的契约）：每一种失败都是 reason，卡片据此回落。
        const outcome = await adoptQoderSignIn({
          ...(options.env === undefined ? {} : { env: options.env }),
          ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
        })
        if (outcome.adopted !== undefined) {
          await saveAdoptedCredential(outcome.adopted)
          await refreshCatalogAndAnnounce(true)
        }
        // adopt 失败**永不阻断**，所以这一条直接返回裸 DTO（信封会把它误判成一次失败）。
        return sendJson(response, 200, outcome.result as QoderAdoptResultDto)
      }

      if (path === 'connection/test') {
        if (method !== 'POST') return sendMethodNotAllowed(response)
        if (!isSameOriginMutation(request)) return sendCrossOrigin(response)
        // 探针是**验活**而不是发一次生成请求：对目录端点做一次带凭据的 GET 并计时，
        // 便宜且不花额度。
        return sendJson(response, 200, await probeConnection(accountPool, fetchFn, options.env))
      }

      if (path === 'quota') {
        if (method !== 'POST') return sendMethodNotAllowed(response)
        if (!isSameOriginMutation(request)) return sendCrossOrigin(response)
        // 一次失败的额度读不是一次失败的请求：契约让 quota 可空，卡片照旧渲染。
        await quotaRefresh.run(() => refreshQuota(true))
        await sotaRefresh.run(() => refreshSotaAvailability(true))
        return sendJson(response, 200, { ok: true, value: await readStatus() })
      }

      if (path === 'catalog/refresh') {
        if (method !== 'POST') return sendMethodNotAllowed(response)
        if (!isSameOriginMutation(request)) return sendCrossOrigin(response)
        // 事件在**目录真的换掉之后**发（refreshCatalogAndAnnounce 里），不是无条件发。
        await refreshCatalogAndAnnounce(true)
        return sendJson(response, 200, { ok: true, value: await readStatus() })
      }

      return sendJson(response, 404, { ok: false, error: 'Route not found.' })
    } catch (error) {
      return sendJson(response, 500, { ok: false, error: messageOf(error) })
    }
  }

  const dispose = ctx.webServer.register({ kind: 'prefix', path: QODER_ROUTE_PREFIX, handler })
  return () => {
    disposed = true
    clearInterval(sotaTimer)
    checkinService?.dispose()
    dispose()
  }
}

/**
 * 插件启动时的一次目录预热（**非阻塞**，调用方不许 await）。
 *
 * 解决的问题见 client.ts 的 {@link warmQoderModelCatalog}：`cachedCatalog` 是进程内
 * 的，宿主重启后它是空的，而磁盘快照里明明躺着上一次的真实目录；在用户第一次打开
 * 设置页之前，`adapter.listModels` 读到的就是随包兜底表（15 条缺省模型），模型
 */
export async function warmQoderCatalogOnStartup(
  ctx: Context,
  options: QoderRouteOptions = {},
): Promise<void> {
  const accountPool = options.accountPool
  if (accountPool === undefined) return
  const fetchFn = options.fetchFn ?? fetch
  // 池里没有账号时上游一定会拒：白打一次，而且启动时连凭据都读不出来。
  const target = await accountPool.getQuotaReadTarget(fetchFn).catch(() => null)
  if (target === null) return
  const region = target.credentials.region
  // 基线与结果都取自**同一个**指纹函数（client.ts 的 qoderCatalogFingerprint），
  // 与 refreshCatalogAndAnnounce 是同一条判词：目录没换就没有任何订阅方需要重读。
  const baseline = await warmQoderModelCatalog(upstreamCredentialOf(target.credentials), {
    fetchFn,
    ...(options.env === undefined ? {} : { env: options.env }),
  })
  if (qoderCatalogFingerprint(region) !== baseline) ctx.emit?.('llm/adapters-updated')
  // 用此刻而不是 baseline，是为了让上面已经发过的那一次不会被重发。
  void observeQoderCatalogChange(ctx, region, qoderCatalogFingerprint(region))
}

/**
 * 盯一次「后台刷新有没有真的换掉目录」，换了就发一次 `llm/adapters-updated`。
 *
 * 存在的理由是**预热不等网络**：启动那一刻缓存里是磁盘快照，上游那一版要等后台刷新
 * 落地才知道。用户此时可能已经打开了模型选择器，而它读到的还是快照那一版——目录真的
 * 变了却没人通知，选择器就会一直停在旧的一版上，直到下一拍轮询。
 */
async function observeQoderCatalogChange(
  ctx: Context,
  region: QoderRegion,
  before: string,
): Promise<void> {
  const deadline = Date.now() + QODER_CATALOG_OBSERVE_MS
  // 只在「确实还有一次刷新没落地或还没跑」时等：判定口径留在 client.ts，不在这里另写。
  while (qoderCatalogNeedsRefresh(region, Date.now()) && Date.now() < deadline) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, QODER_CATALOG_OBSERVE_POLL_MS)
      timer.unref?.()
    })
  }
  if (qoderCatalogFingerprint(region) !== before) ctx.emit?.('llm/adapters-updated')
}

/**
 * 显式连通性测试。
 *
 * 探针是**验活**而不是发一次生成请求：对目录端点做一次 COSY 签名的 GET 并计时，
 * 便宜且不花额度。它答「这把凭据还能不能读这个区域的目录」，
 * 答不了「这个模型能不能被调用」——后者要花一次真实生成，交给用户发第一条消息。
 */
async function probeConnection(
  accountPool: QoderAccountPool | undefined,
  fetchFn: typeof fetch,
  env: NodeJS.ProcessEnv | undefined,
): Promise<QoderConnectionDto> {
  const checkedAt = Date.now()
  const target = accountPool === undefined ? null : await accountPool.getQuotaReadTarget(fetchFn).catch(() => null)
  if (target === null) {
    return {
      connected: false,
      latencyMs: 0,
      account: null,
      model: null,
      checkedAt,
      error: t('qo.notSignedIn', { provider: PROVIDER_NAME }),
    }
  }
  const credentials = upstreamCredentialOf(target.credentials)
  const started = Date.now()
  try {
    const url = qoderModelListUrl(credentials.region, env ?? process.env)
    const headers = buildQoderCosyHeaders(qoderCosyIdentityOf(credentials, env ?? process.env), {
      encodedBody: '',
      url,
      accept: 'application/json',
      withContentType: false,
    })
    const response = await fetchFn(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      return {
        connected: false,
        latencyMs: Date.now() - started,
        account: null,
        model: null,
        checkedAt,
        error: t('qo.catalogHttp', { status: response.status })
          + (detail === '' ? '' : '：' + detail.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 160)),
      }
    }
    // 只解析、不发布：探针的结果不进目录缓存（缓存由 refreshCatalog 负责写盘与去重）。
    const entries = parseQoderModelListing(await response.json().catch(() => undefined) as unknown, credentials.region)
    const accounts = await accountPool!.listAccounts().catch(() => [])
    return {
      connected: true,
      latencyMs: Date.now() - started,
      account: accounts.find((entry) => entry.id === target.accountId) ?? null,
      model: entries[0]?.id ?? null,
      checkedAt,
    }
  } catch (error) {
    return {
      connected: false,
      latencyMs: Date.now() - started,
      account: null,
      model: null,
      checkedAt,
      error: messageOf(error),
    }
  }
}
