
/** 凭据会过期且可刷新；PAT 本体仅存 host 侧，用于重新兑换 job token。 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import z from '@deepseek-ai/schemastery'
import { t } from '../../common/i18n/index.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import { WindowsDpapiCredentialStore } from '../../infra/storage/token-store-windows.ts'
import { MacKeychainCredentialStore } from '../../infra/storage/token-store-macos.ts'
import { SecretServiceCredentialStore } from '../../infra/storage/credential-store-secret-service.ts'
import { dshHomeDir } from '../../common/home.ts'
import { hasRegister, resolveSettingsNamespace, type SettingsScope } from '../../common/settings-compat.ts'
import {
  mergeContextWindowOverrides,
  type ContextWindowOverridePatch,
} from '../../common/context-window-overrides.ts'
import type { QoderReasoningEffort, QoderRegion } from '../../../shared/qoder-contracts.ts'
import {
  QODER_REASONING_EFFORTS,
  isQoderReasoningEffort,
  isQoderRegion,
} from '../../../shared/qoder-contracts.ts'
import { listModelIds } from './model-catalog.ts'
import {
  PROVIDER_ID,
  QODER_DEFAULT_TOKEN_TTL_MS,
  QODER_EXPIRY_SAFETY_MS,
  QODER_REFRESH_AHEAD_MS,
} from './types.ts'

export const QODER_PREFERENCES_NAMESPACE = 'dsh-qoder'

/**
 * 这份凭据是从哪条路来的。
 *
 * - `device`：浏览器设备流（仅全球区）。
 * - `pat`：用户手动粘贴的 Personal Access Token 兑换来的 job token。
 * - `adopt`：从本机 qodercli 客户端读来的登录态快照。
 */
export type QoderCredentialOrigin = 'device' | 'pat' | 'adopt'

export const QODER_CLI_CREDENTIAL_SOURCE = 'qoder-cli'

/**
 * 一份可服务请求的 Qoder 凭据。
 * 真正发请求只用 `accessToken`（Bearer + COSY 载荷里的 `security_oauth_token`）。
 */
export interface QoderCredentials {
  /** 真正发请求用的 job/device token。Host-only，永不过共享边界。 */
  accessToken: string
  refreshToken: string | null
  /** 过期时刻（Unix 毫秒，已含安全边）；上游没给时按兑换时刻 + 24h 兜底。 */
  expiresAt: number
  /** 凭据自述的区域；**端点由它唯一决定**，不另存一份。 */
  region: QoderRegion
  origin: QoderCredentialOrigin
  uid: string | null
  email: string | null
  accountName: string | null
  /**
   * PAT 来源的凭据留住的 PAT 本体（`pt-...`）。
   */
  personalToken: string | null
  organizationId: string | null
  organizationTags: string[]
  /** `Cosy-Data-Policy` 的取值开关：true → `agree`，否则 `disagree`（fixture 的默认）。 */
  dataPolicyAgreed: boolean
  authenticatedAt: number

  // --- adopt 判别式：另外两条路来的凭据没有这三个字段 ------------------------
  adopted?: true
  source?: typeof QODER_CLI_CREDENTIAL_SOURCE
  sourcePath?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(t('qo.credentialFieldInvalid', { provider: 'Qoder', key }))
  return value
}

function isOrigin(value: unknown): value is QoderCredentialOrigin {
  return value === 'device' || value === 'pat' || value === 'adopt'
}

/**
 * 校验并归一化一份落盘的凭据。
 *
 * 缺的字段一律拒绝而不是补默认值：缺 `accessToken` 的凭据发出去一定是一次 401；
 * 缺 `uid` 的凭据在 CN 会被报「Login expired」（105）——但它不拒绝：全球区对这个字段
 * 更宽容，而号池装配侧会在发卡前尽力补齐（oauth.ts 的 userinfo 步骤）。
 */
export function parseQoderCredentials(value: unknown): QoderCredentials {
  if (!isRecord(value)) throw new Error(t('qo.credentialPayloadInvalid', { provider: 'Qoder' }))
  const accessToken = asString(value.accessToken)
  if (accessToken === undefined) throw new Error(t('qo.credentialNoToken', { provider: 'Qoder' }))
  if (!isQoderRegion(value.region)) throw new Error(t('qo.credentialRegionInvalid', { provider: 'Qoder' }))
  const origin = isOrigin(value.origin)
    ? value.origin
    : isAdoptedSnapshot(value) ? 'adopt' : 'device'
  const credentials: QoderCredentials = {
    accessToken,
    refreshToken: optionalString(value, 'refreshToken') ?? null,
    expiresAt: asFiniteNumber(value.expiresAt) ?? 0,
    region: value.region,
    origin,
    uid: optionalString(value, 'uid') ?? null,
    email: optionalString(value, 'email') ?? null,
    accountName: optionalString(value, 'accountName') ?? null,
    personalToken: optionalString(value, 'personalToken') ?? null,
    organizationId: optionalString(value, 'organizationId') ?? null,
    organizationTags: Array.isArray(value.organizationTags)
      ? value.organizationTags.filter((tag): tag is string => typeof tag === 'string' && tag !== '')
      : [],
    dataPolicyAgreed: value.dataPolicyAgreed === true,
    authenticatedAt: asFiniteNumber(value.authenticatedAt) ?? 0,
  }
  if (origin === 'adopt') {
    credentials.adopted = true
    credentials.source = QODER_CLI_CREDENTIAL_SOURCE
    const sourcePath = optionalString(value, 'sourcePath')
    if (sourcePath !== undefined) credentials.sourcePath = sourcePath
  }
  return credentials
}

function isAdoptedSnapshot(value: Record<string, unknown>): boolean {
  return value.adopted === true && value.source === QODER_CLI_CREDENTIAL_SOURCE
}

/**
 * 一份凭据是不是 adopt 快照（号池与适配器据此知道它的上游权威是 qodercli 的文件）。
 *
 * 它读的是**凭据对象本身**而不是某个内存标记（同 step-code 的同名函数的理由）。
 */
export function isAdoptedQoderCredential(credentials: QoderCredentials): boolean {
  return isAdoptedSnapshot(credentials as unknown as Record<string, unknown>)
}

export function qoderCredentialsExpireAt(credentials: QoderCredentials): number {
  if (credentials.expiresAt > 0) return credentials.expiresAt
  return (credentials.authenticatedAt > 0 ? credentials.authenticatedAt : Date.now()) + QODER_DEFAULT_TOKEN_TTL_MS
}

export function qoderCredentialsNeedRefresh(credentials: QoderCredentials, now: number): boolean {
  return qoderCredentialsExpireAt(credentials) - QODER_REFRESH_AHEAD_MS < now
}

/**
 * 兑换/刷新响应里的过期时刻 → Unix 毫秒（已含 5 分钟安全边）。
 */
export function qoderExpiresAtFrom(expiresAt: unknown, expiresIn: unknown, now: number = Date.now()): number {
  const numeric = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
  const absolute = numeric(expiresAt)
  if (absolute !== undefined) {
    const ms = absolute > 1e12 ? absolute : absolute * 1000
    return ms - QODER_EXPIRY_SAFETY_MS
  }
  if (typeof expiresAt === 'string' && expiresAt.trim() !== '') {
    const parsed = Date.parse(expiresAt)
    if (Number.isFinite(parsed)) return parsed - QODER_EXPIRY_SAFETY_MS
    const asNumber = Number(expiresAt)
    if (Number.isFinite(asNumber) && asNumber > 0) {
      return (asNumber > 1e12 ? asNumber : asNumber * 1000) - QODER_EXPIRY_SAFETY_MS
    }
  }
  const relative = numeric(expiresIn)
  if (relative !== undefined) {
    // expires_in 的单位两份来源不一致：量级判别（< 10^7 视为秒，否则视为毫秒）。
    return now + (relative < 1e7 ? relative * 1000 : relative) - QODER_EXPIRY_SAFETY_MS
  }
  return now + QODER_DEFAULT_TOKEN_TTL_MS - QODER_EXPIRY_SAFETY_MS
}

/** 凭据文件路径（本线路自己拥有；号池把主账号镜像到这里）。 */
export function credentialPath(): string {
  return path.join(dshHomeDir(), 'storages', 'qoder-credentials.json')
}

export function modelSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'qoder-models.json')
}

/**
 * machine id 文件路径（本线路自己持有的那份）。
 *
 * adopt 优先读 qodercli 的 `~/.qoder/.auth/machine_id`（解密它的凭据文件必须用那把
 * 原配 key）；本线路自己发请求用的 machine id 落在这里——不与 qodercli 的混用，
 * 也不写它的目录（读取顺序见 cosy.ts）。
 */
export function machineIdPath(): string {
  return path.join(dshHomeDir(), 'storages', 'qoder-machine-id')
}

function credentialAccount(filePath: string): string {
  return createHash('sha256').update(path.resolve(filePath)).digest('hex')
}

function createCredentialBackend<T>(
  filePath: string,
  parse: (value: unknown) => T,
  label: string,
): CredentialStore<T> {
  if (process.platform === 'win32') {
    return new WindowsDpapiCredentialStore(filePath + '.dpapi', parse)
  }
  if (process.platform === 'darwin') {
    return new MacKeychainCredentialStore(PROVIDER_ID, credentialAccount(filePath), parse)
  }
  if (process.platform === 'linux') {
    return new SecretServiceCredentialStore(PROVIDER_ID, credentialAccount(filePath), parse)
  }
  throw new Error(t('qo.storeUnsupportedPlatform', { label }))
}

// 登录、刷新回写与适配器流共享同一条落盘顺序。
const credentialOperations = new Map<string, Promise<void>>()

function serialize<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const resolved = path.resolve(key)
  const result = (credentialOperations.get(resolved) || Promise.resolve()).then(operation)
  const settled = result.then(() => undefined, () => undefined)
  credentialOperations.set(resolved, settled)
  void settled.then(() => {
    if (credentialOperations.get(resolved) === settled) credentialOperations.delete(resolved)
  })
  return result
}

/**
 * 加密凭据存储。
 *
 * 与兄弟线路同构：写入之后回读比对；按路径排队，避免并发写互相覆盖。
 */
export class QoderCredentialStore {
  // 显式声明而不是构造函数参数属性：Node 的类型擦除加载器不接受参数属性。
  private readonly filePath: string
  private readonly backend: CredentialStore<QoderCredentials>

  constructor(filePath: string = credentialPath(), backend?: CredentialStore<QoderCredentials>) {
    this.filePath = filePath
    this.backend = backend ?? createCredentialBackend(filePath, parseQoderCredentials, 'Qoder')
  }

  path(): string {
    if (process.platform === 'win32') return this.filePath + '.dpapi'
    const kind = process.platform === 'darwin' ? 'Keychain' : 'Secret Service'
    return kind + ': ' + PROVIDER_ID + '/' + credentialAccount(this.filePath)
  }

  read(): Promise<QoderCredentials | null> {
    return serialize(this.filePath, () => this.backend.load())
  }

  write(credentials: QoderCredentials): Promise<void> {
    return serialize(this.filePath, async () => {
      const normalized = parseQoderCredentials(credentials)
      await this.backend.save(normalized)
      const restored = await this.backend.load()
      if (!isDeepStrictEqual(restored, normalized)) {
        throw new Error(t('qo.encryptedWriteVerifyFailed', { provider: 'Qoder' }))
      }
    })
  }

  delete(): Promise<void> {
    return serialize(this.filePath, () => this.backend.clear())
  }
}

/**
 * 本线路设置文档里**用户自己**的那一半。
 *
 * 随包目录 `QODER_MODEL_CATALOG_*` 刻意不存：它跟着代码走（同 step-code 的理由）。
 */
export interface QoderModelSettings {
  enabled?: boolean
    /**
   * 用户勾选的模型 id，**三态**：
   *
   * - `null` = 不过滤（全部可用）——出厂默认，也是「这条线路没被挑过」的状态。
   * - `[]` = 用户明确把每一个模型都关掉（一个都不可用）。
   * - 非空 = 白名单，只有列出的那些可用。
   */
  enabledModelIds: string[] | null
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: QoderReasoningEffort | null
  selectedAccountId: string | null
  /**
   * 每日签到是否启用。
   *
   * 默认 **false**：签到会真的向用户账号发请求并领取积分，属于「用户没要求就不该做」的动作；
   * 关闭时列表与领取两个动作都不触达上游（路由直接返回未启用，见 routes.ts）。
   */
  checkinEnabled: boolean
  /**
   * 是否由后台调度器自动领取。
   *
   * 默认 **false**，且只有与 `checkinEnabled` 同时开启才生效：自动领取会真的以用户账号
   * 提交领取，升级插件不能替用户做这个决定。
   */
  checkinAutoClaim: boolean
  /**
   * SOTA 模型是否只允许使用仍有有效 SOTA 专属积分的账号。
   *
   * 默认 **false**：旧配置与现有行为完全一致；开启后 Sonus/Cantus 不会落到没有可用
   * SOTA 积分的账号上。
   */
  sotaModelsRequireCredits: boolean
    /**
   * 勾选语义的**迁移标记**：`QODER_SELECTION_VERSION` 表示「这份文档由三态代码写过」。
   *
   * 为什么需要它（删掉它等于升级即坏）：三态之前，`defaultQoderModelSettings()` 返回的是
   * `enabledModelIds: [...DEFAULT_VISIBLE_MODEL_IDS]`，而 qoder 的
   * `DEFAULT_VISIBLE_MODEL_IDS` 就是 `[]`。所以**每一个老用户的落盘文件里都写着
   */
  selectionVersion: number
}

/**
 * 当前勾选语义的版本号。1 = 三态（null / [] / 白名单）。
 *
 * 只增不减：以后若再改语义，把它 +1 并补一条新的迁移分支，而不是复用旧编号。
 */
export const QODER_SELECTION_VERSION = 1

export interface QoderSettingsPatch {
  enabled?: boolean
  /** 三态补丁：`null` 是**值**（回到不过滤），`[]` 也是值（全关），不是「没带这个字段」。 */
  enabledModelIds?: string[] | null
  /** 补丁而不是整张表：`null` 必须能作为一个**值**活下来（卡片的「恢复目录默认」）。 */
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: QoderReasoningEffort | null
  selectedAccountId?: string | null
  checkinEnabled?: boolean
  checkinAutoClaim?: boolean
  sotaModelsRequireCredits?: boolean
}

/**
 * 路由与适配器共用的接缝（与 step-code 同一个形状，`status()` 同步的理由也相同）。
 */
export interface QoderPreferenceStore {
  ready(): Promise<void>
  status(): QoderModelSettings
  update(patch: QoderSettingsPatch): Promise<QoderModelSettings>
}

export function defaultQoderModelSettings(): QoderModelSettings {
  return {
    enabled: true,
    enabledModelIds: null,
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    selectedAccountId: null,
    checkinEnabled: false,
    checkinAutoClaim: false,
    sotaModelsRequireCredits: false,
    selectionVersion: QODER_SELECTION_VERSION,
  }
}

/**
 * 这份**原始**设置文档是否还停在旧语义上、需要一次迁移落盘。
 */
export function needsQoderSelectionMigration(value: unknown): boolean {
  if (!isRecord(value)) return false
  const version = typeof value.selectionVersion === 'number' ? value.selectionVersion : 0
  if (version >= QODER_SELECTION_VERSION) return false
  return Array.isArray(value.enabledModelIds) && value.enabledModelIds.length === 0
}

/**
 * 归一化一份解析出来的设置文档。什么都不抛：手改过或降级过的文档必须降级成一份
 * 可用的选择，而不是让整条线路不可用。
 */
export function parseQoderModelSettings(value: unknown): QoderModelSettings {
  if (!isRecord(value)) return defaultQoderModelSettings()
  // 数组（**包括空数组**）是用户的选择，如实保留；缺失或不是数组 = 没挑过 = 不过滤。
  const stored = Array.isArray(value.enabledModelIds)
    ? value.enabledModelIds.filter((id): id is string => typeof id === 'string')
    : null
  // `defaultQoderModelSettings()` 就返回 `[...DEFAULT_VISIBLE_MODEL_IDS]`，而它是
  // 模型都不剩，所以这里把它翻成 `null`。
  // 幂等性靠标记本身：迁移后写回的文档带着 `selectionVersion`，下次读到就走
  const selectionVersion = typeof value.selectionVersion === 'number' ? value.selectionVersion : 0
  const enabledModelIds = selectionVersion < QODER_SELECTION_VERSION && stored !== null && stored.length === 0
    ? null
    : stored
  const contextWindowOverrides: Record<string, number> = {}
  if (isRecord(value.contextWindowOverrides)) {
    for (const [modelId, raw] of Object.entries(value.contextWindowOverrides)) {
      if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        contextWindowOverrides[modelId] = Math.floor(raw)
      }
    }
  }
  return {
    // 只有显式 false 才是关闭：键缺失是出厂状态。
    enabled: value.enabled !== false,
    enabledModelIds,
    contextWindowOverrides,
    defaultReasoningEffort: isQoderReasoningEffort(value.defaultReasoningEffort)
      ? value.defaultReasoningEffort
      : null,
    selectedAccountId: asString(value.selectedAccountId) ?? null,
    checkinEnabled: value.checkinEnabled === true,
    checkinAutoClaim: value.checkinAutoClaim === true,
    sotaModelsRequireCredits: value.sotaModelsRequireCredits === true,
    selectionVersion: QODER_SELECTION_VERSION,
  }
}

export function mergeQoderSettings(
  current: QoderModelSettings,
  patch: QoderSettingsPatch,
): QoderModelSettings {
  return {
    enabled: patch.enabled !== undefined ? patch.enabled : current.enabled !== false,
    checkinEnabled: patch.checkinEnabled !== undefined ? patch.checkinEnabled : current.checkinEnabled === true,
    checkinAutoClaim: patch.checkinAutoClaim !== undefined
      ? patch.checkinAutoClaim
      : current.checkinAutoClaim === true,
    sotaModelsRequireCredits: patch.sotaModelsRequireCredits !== undefined
      ? patch.sotaModelsRequireCredits
      : current.sotaModelsRequireCredits === true,
    // `null` 与 `[]` 都是**真实值**（不过滤 / 全关），不是「这个补丁没带这个字段」；
    // 只有 `undefined` 才是没带。
    enabledModelIds: patch.enabledModelIds !== undefined
      ? patch.enabledModelIds
      : current.enabledModelIds,
    contextWindowOverrides: patch.contextWindowOverrides !== undefined
      ? mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides)
      : current.contextWindowOverrides,
    defaultReasoningEffort: patch.defaultReasoningEffort !== undefined
      ? patch.defaultReasoningEffort
      : current.defaultReasoningEffort,
    selectedAccountId: patch.selectedAccountId !== undefined
      ? patch.selectedAccountId
      : current.selectedAccountId ?? null,
    selectionVersion: QODER_SELECTION_VERSION,
  }
}

/**
 * 凭据旁边的设置文件（没有 register 接缝的 harness 启动时读的就是它）。
 * 写入走「临时文件 + rename」，写完立刻回读比对再报告成功。
 */
export class QoderModelSettingsStore {
  private readonly filePath: string

  constructor(filePath: string = modelSettingsPath()) {
    this.filePath = filePath
  }

  path(): string {
    return this.filePath
  }

  /**
   * 读一份设置，**并顺手完成一次性迁移**。
   *
   * 迁移必须落盘（否则下一次读到的还是同一份旧文档），所以整个「读 → 判断 → 写回」
   * 跑在 {@link serialize} 的同一条按路径队列里：与 `updateSettings` 的读-改-写互斥，
   * 不会出现「迁移写把用户刚提交的选择覆盖回去」这种顺序问题。
   */
  read(): Promise<QoderModelSettings> {
    return serialize(this.filePath, async () => {
      const raw = await this.readRaw()
      const parsed = parseQoderModelSettings(raw)
      if (needsQoderSelectionMigration(raw)) {
        try {
          await this.write(parsed)
        } catch {
          // 迁移落盘失败不该让设置读不出来：内存里的结果已经是迁移后的值，
          // 而且下次读取会再试一次（迁移是幂等的）。
        }
      }
      return parsed
    })
  }

  /** 不做迁移的裸读；只给已经在队列里的调用方用（避免 serialize 自我嵌套死锁）。 */
  private async readRaw(): Promise<unknown> {
    try {
      return JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown
    } catch {
      return undefined
    }
  }

  async write(settings: QoderModelSettings): Promise<void> {
    // 写出去的一律是当前语义：selectionVersion 是「这份文件已被新代码写过」的凭证。
    const document: QoderModelSettings = { ...settings, selectionVersion: QODER_SELECTION_VERSION }
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    const temporary = this.filePath + '.tmp.' + Date.now()
    await fs.writeFile(temporary, JSON.stringify(document, null, 2) + '\n', 'utf8')
    await fs.rename(temporary, this.filePath)
    const restored = parseQoderModelSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
    if (!isDeepStrictEqual(restored, document)) {
      throw new Error(t('qo.modelSettingsWriteFailed', { provider: 'Qoder' }))
    }
  }

  /** 在与凭据写入同一条按路径排队的锁里做「读-改-写」。 */
  updateSettings(patch: QoderSettingsPatch): Promise<QoderModelSettings> {
    return serialize(this.filePath, async () => {
      // 这里不能再走公开的 read()：它自己也去抢同一条队列，会把队列卡死。
      // 裸读 + parse 已经包含迁移语义（旧 `[]` 读成 `null`），写回时再盖上标记。
      const next = mergeQoderSettings(parseQoderModelSettings(await this.readRaw()), patch)
      await this.write(next)
      return next
    })
  }
}

/**
 * 把模型选择绑到 DSH 设置文档（harness 还提供 register 接缝时），
 * 否则绑到凭据旁边的 JSON 文件。
 */
export function registerQoderPreferenceStore(
  settings?: unknown,
  fallbackStore: QoderModelSettingsStore = new QoderModelSettingsStore(),
): QoderPreferenceStore {
  if (!hasRegister(settings)) {
    let snapshot: QoderModelSettings = defaultQoderModelSettings()
    const warmed = fallbackStore.read().then((stored) => { snapshot = stored }).catch(() => undefined)
    return {
      ready: () => warmed,
      status: () => snapshot,
      update: async (patch) => {
        snapshot = await fallbackStore.updateSettings(patch)
        return snapshot
      },
    }
  }

  const scope = settings.register(resolveSettingsNamespace(QODER_PREFERENCES_NAMESPACE), z.object({
    enabled: z.boolean().default(true),
    // 三态：null = 不过滤（缺省），[] = 全关，非空 = 白名单。见本函数上方那段注释。
    enabledModelIds: z.union([z.array(z.string()), z.const(null)]).default(null),
    contextWindowOverrides: z.dict(z.number()).default({}),
    defaultReasoningEffort: z
      .union([
        ...QODER_REASONING_EFFORTS.map((effort) => z.const(effort)),
        z.const(null),
      ])
      .default(null),
    selectedAccountId: z.union([z.string(), z.const(null)]).default(null),
    // 签到开关：缺省**必须是 false**——签到会以用户账号真的调上游并领取奖励。
    checkinEnabled: z.boolean().default(false),
    // 自动领取同样必须显式开启；旧文档缺字段时保持关闭。
    checkinAutoClaim: z.boolean().default(false),
    // SOTA 保护同样必须显式开启；旧文档缺字段时保持现有路由行为。
    sotaModelsRequireCredits: z.boolean().default(false),
    // 缺省**必须是 0 而不是当前版本**：旧代码的 `update()` 写的是
    // `enabledModelIds: normalized.enabledModelIds ?? []`，所以 register 文档里
    // 那些文档会被读成「全关」——升级即坏的同一个坑，只是换了个后端。
    selectionVersion: z.number().default(0),
  })) as SettingsScope<{
    enabled?: boolean
    enabledModelIds?: string[] | null
    contextWindowOverrides: Record<string, number>
    defaultReasoningEffort: QoderReasoningEffort | null
    selectedAccountId: string | null
    checkinEnabled?: boolean
    checkinAutoClaim?: boolean
    sotaModelsRequireCredits?: boolean
    selectionVersion?: number
  }>

  const currentValue = (): QoderModelSettings => {
    // 与文件后端走**同一个**解析函数：三态与迁移规则只有一份实现。
    return parseQoderModelSettings(scope.get())
  }

  return {
    ready: async () => undefined,
    status: currentValue,
    update: async (patch) => {
      const normalized = mergeQoderSettings(currentValue(), patch)
      await scope.update({
        enabled: normalized.enabled !== false,
        // 如实写：`null` 就是不过滤，**不要**折成 `[]`（那会被读成「全关」）。
        enabledModelIds: normalized.enabledModelIds,
        contextWindowOverrides: normalized.contextWindowOverrides,
        defaultReasoningEffort: normalized.defaultReasoningEffort,
        selectedAccountId: normalized.selectedAccountId,
        // 签到开关必须跟着写：漏掉它，`scope.update` 之外的一切都白做——用户勾上的
        checkinEnabled: normalized.checkinEnabled,
        checkinAutoClaim: normalized.checkinAutoClaim,
        sotaModelsRequireCredits: normalized.sotaModelsRequireCredits,
        selectionVersion: QODER_SELECTION_VERSION,
      })
      // 同时镜像进文件（下一次跑在没有 register 接缝的 harness 上时用户的选择还在）。
      void fallbackStore.updateSettings(patch).catch(() => undefined)
      return normalized
    },
  }
}

export { listModelIds }
