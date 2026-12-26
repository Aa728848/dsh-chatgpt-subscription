/** 凭据会过期且可刷新；PAT 本体仅存 host 侧，用于重新兑换 job token。 */

import z from '@deepseek-ai/schemastery'
import { isRecord } from '../../common/json-utils.ts'
import { t } from '../../common/i18n/index.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import { VerifiedCredentialStore } from '../../infra/storage/platform-token-store.ts'
import { createRegisteredPreferenceStore } from '../../common/settings-compat.ts'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import {
  RegionalModelSettingsStore,
  attachAdoptMetadata,
  finiteNumber,
  isAdoptedSnapshot,
  mergeRegionalSettingsBase,
  nonEmptyString,
  optionalTypedString,
  parseRegionalSettingsBase,
  regionalSettingsSchemaBase,
  storageFilePath,
  type RegionalModelSettingsBase,
  type RegionalPreferenceStore,
  type RegionalSettingsPatchBase,
} from '../_shared/regional-token-store.ts'
import type { QoderReasoningEffort, QoderRegion } from '../../../shared/qoder-contracts.ts'
import {
  QODER_REASONING_EFFORTS,
  isQoderReasoningEffort,
  isQoderRegion,
} from '../../../shared/qoder-contracts.ts'
import { listModelIds } from './model-catalog.ts'
import { isValidQoderMaxOutputTokens } from './output-budget.ts'
import {
  PROVIDER_ID,
  QODER_DEFAULT_TOKEN_TTL_MS,
  QODER_EXPIRY_SAFETY_MS,
  QODER_REFRESH_AHEAD_MS,
} from './types.ts'

export const QODER_PREFERENCES_NAMESPACE = 'dsh-qoder'

/** 凭据来源：`device` 浏览器设备流、`pat` PAT 兑换 job token、`adopt` qodercli 快照。 */
export type QoderCredentialOrigin = 'device' | 'pat' | 'adopt'

export const QODER_CLI_CREDENTIAL_SOURCE = 'qoder-cli'

/** 可服务请求的 Qoder 凭据（`accessToken` 与 `personalToken` 仅存 host 侧，端点由 `region` 决定）。 */
export interface QoderCredentials {
  accessToken: string
  refreshToken: string | null
  /** 过期时刻（Unix 毫秒，已含安全边）；缺失时按兑换时刻 + 24h 兜底。 */
  expiresAt: number
  region: QoderRegion
  origin: QoderCredentialOrigin
  uid: string | null
  email: string | null
  accountName: string | null
  /** PAT 来源保留的 PAT 本体（`pt-...`）。 */
  personalToken: string | null
  organizationId: string | null
  organizationTags: string[]
  /** `Cosy-Data-Policy` 开关：true → `agree`，否则 `disagree`。 */
  dataPolicyAgreed: boolean
  authenticatedAt: number
  adopted?: true
  source?: typeof QODER_CLI_CREDENTIAL_SOURCE
  sourcePath?: string
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  return optionalTypedString(record, key, (field) => t('qo.credentialFieldInvalid', { provider: 'Qoder', key: field }))
}

function isOrigin(value: unknown): value is QoderCredentialOrigin {
  return value === 'device' || value === 'pat' || value === 'adopt'
}

/** 校验并归一化落盘凭据；缺 `uid` 不在此拒绝，全球区可放行且号池会在发卡前补齐。 */
export function parseQoderCredentials(value: unknown): QoderCredentials {
  if (!isRecord(value)) throw new Error(t('qo.credentialPayloadInvalid', { provider: 'Qoder' }))
  const accessToken = nonEmptyString(value.accessToken)
  if (accessToken === undefined) throw new Error(t('qo.credentialNoToken', { provider: 'Qoder' }))
  if (!isQoderRegion(value.region)) throw new Error(t('qo.credentialRegionInvalid', { provider: 'Qoder' }))
  const origin = isOrigin(value.origin)
    ? value.origin
    : isAdoptedSnapshot(value, QODER_CLI_CREDENTIAL_SOURCE) ? 'adopt' : 'device'
  const credentials: QoderCredentials = {
    accessToken,
    refreshToken: optionalString(value, 'refreshToken') ?? null,
    expiresAt: finiteNumber(value.expiresAt) ?? 0,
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
    authenticatedAt: finiteNumber(value.authenticatedAt) ?? 0,
  }
  if (origin === 'adopt') {
    attachAdoptMetadata(credentials, QODER_CLI_CREDENTIAL_SOURCE, optionalString(value, 'sourcePath'))
  }
  return credentials
}

/** 一份凭据是不是 adopt 快照（直接读取落盘对象字段以跨重启生效）。 */
export function isAdoptedQoderCredential(credentials: QoderCredentials): boolean {
  return isAdoptedSnapshot(credentials as unknown as Record<string, unknown>, QODER_CLI_CREDENTIAL_SOURCE)
}

export function qoderCredentialsExpireAt(credentials: QoderCredentials): number {
  if (credentials.expiresAt > 0) return credentials.expiresAt
  return (credentials.authenticatedAt > 0 ? credentials.authenticatedAt : Date.now()) + QODER_DEFAULT_TOKEN_TTL_MS
}

export function qoderCredentialsNeedRefresh(credentials: QoderCredentials, now: number): boolean {
  return qoderCredentialsExpireAt(credentials) - QODER_REFRESH_AHEAD_MS < now
}

/** 兑换/刷新响应里的过期时刻 → Unix 毫秒（已含安全边）。 */
export function qoderExpiresAtFrom(expiresAt: unknown, expiresIn: unknown, now: number = Date.now()): number {
  const positive = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
  const absolute = positive(expiresAt)
  if (absolute !== undefined) {
    return (absolute > 1e12 ? absolute : absolute * 1000) - QODER_EXPIRY_SAFETY_MS
  }
  if (typeof expiresAt === 'string' && expiresAt.trim() !== '') {
    const parsed = Date.parse(expiresAt)
    if (Number.isFinite(parsed)) return parsed - QODER_EXPIRY_SAFETY_MS
    const asNumber = Number(expiresAt)
    if (Number.isFinite(asNumber) && asNumber > 0) {
      return (asNumber > 1e12 ? asNumber : asNumber * 1000) - QODER_EXPIRY_SAFETY_MS
    }
  }
  const relative = positive(expiresIn)
  if (relative !== undefined) {
    // 不同来源的 expires_in 单位不一致：量级 < 10^7 视为秒，否则视为毫秒。
    return now + (relative < 1e7 ? relative * 1000 : relative) - QODER_EXPIRY_SAFETY_MS
  }
  return now + QODER_DEFAULT_TOKEN_TTL_MS - QODER_EXPIRY_SAFETY_MS
}

/** 凭据文件路径（本线路自己拥有；号池把主账号镜像到这里）。 */
export function credentialPath(): string {
  return storageFilePath('qoder-credentials.json')
}

export function modelSettingsPath(): string {
  return storageFilePath('qoder-models.json')
}

/** 本线路自持的 machine id 文件路径，不写入 qodercli 目录。 */
export function machineIdPath(): string {
  return storageFilePath('qoder-machine-id')
}

/** 加密凭据存储（DPAPI / Keychain / Secret Service），按路径串行并回读校验。 */
export class QoderCredentialStore extends VerifiedCredentialStore<QoderCredentials> {
  constructor(filePath: string = credentialPath(), backend?: CredentialStore<QoderCredentials>) {
    super({
      filePath,
      service: PROVIDER_ID,
      parse: parseQoderCredentials,
      unsupportedMessage: () => t('qo.storeUnsupportedPlatform', { label: 'Qoder' }),
      verifyFailedMessage: () => t('qo.encryptedWriteVerifyFailed', { provider: 'Qoder' }),
      backend,
    })
  }
}

export interface QoderModelSettings extends RegionalModelSettingsBase<QoderReasoningEffort> {
  /** 三态模型选择：`null` = 不过滤、`[]` = 全关、非空 = 白名单。 */
  enabledModelIds: string[] | null
  /** 逐模型单次输出上限覆盖；正安全整数且不超过 `QODER_MAX_OUTPUT_TOKENS_CEILING`。 */
  maxTokensOverrides: Record<string, number>
  /** 默认关闭，避免未经用户授权触发上游签到请求。 */
  checkinEnabled: boolean
  /** 默认关闭，且仅在与 `checkinEnabled` 同时开启时自动领取。 */
  checkinAutoClaim: boolean
  /** 为 true 时 SOTA 模型仅路由到仍有有效 SOTA 专属积分的账号。 */
  sotaModelsRequireCredits: boolean
  /** 勾选语义迁移标记，区分旧文档的默认 `[]` 与用户显式全关的 `[]`。 */
  selectionVersion: number
}

/** 当前勾选语义版本号（只增不减）；1 = 三态（null / [] / 白名单）。 */
export const QODER_SELECTION_VERSION = 1

export interface QoderSettingsPatch extends RegionalSettingsPatchBase<QoderReasoningEffort> {
  enabledModelIds?: string[] | null
  /** `null` 删除单个覆盖并恢复 env / 目录 / QCS / 默认基线预算。 */
  maxTokensOverrides?: ContextWindowOverridePatch
  checkinEnabled?: boolean
  checkinAutoClaim?: boolean
  sotaModelsRequireCredits?: boolean
}

export interface QoderPreferenceStore
  extends RegionalPreferenceStore<QoderModelSettings, QoderSettingsPatch> {}

function parseQoderMaxTokensOverrides(value: unknown): Record<string, number> {
  const overrides: Record<string, number> = {}
  if (!isRecord(value)) return overrides
  for (const [modelId, raw] of Object.entries(value)) {
    if (modelId.trim() !== '' && isValidQoderMaxOutputTokens(raw)) {
      overrides[modelId] = raw
    }
  }
  return overrides
}

function mergeQoderMaxTokensOverrides(
  current: Record<string, number> | undefined,
  patch: ContextWindowOverridePatch,
): Record<string, number> {
  const merged: Record<string, number> = { ...(current ?? {}) }
  for (const [modelId, raw] of Object.entries(patch)) {
    if (modelId.trim() === '') continue
    if (raw === null) delete merged[modelId]
    else if (isValidQoderMaxOutputTokens(raw)) merged[modelId] = raw
  }
  return merged
}

export function defaultQoderModelSettings(): QoderModelSettings {
  return {
    enabled: true,
    enabledModelIds: null,
    contextWindowOverrides: {},
    maxTokensOverrides: {},
    defaultReasoningEffort: null,
    selectedAccountId: null,
    checkinEnabled: false,
    checkinAutoClaim: false,
    sotaModelsRequireCredits: false,
    selectionVersion: QODER_SELECTION_VERSION,
  }
}

/** 原始设置文档是否停留在旧空数组语义、需要一次性迁移落盘。 */
export function needsQoderSelectionMigration(value: unknown): boolean {
  if (!isRecord(value)) return false
  const version = typeof value.selectionVersion === 'number' ? value.selectionVersion : 0
  if (version >= QODER_SELECTION_VERSION) return false
  return Array.isArray(value.enabledModelIds) && value.enabledModelIds.length === 0
}

/** 归一化解析后的设置文档；不抛错以免损坏文件阻断线路启动。 */
export function parseQoderModelSettings(value: unknown): QoderModelSettings {
  if (!isRecord(value)) return defaultQoderModelSettings()
  const stored = Array.isArray(value.enabledModelIds)
    ? value.enabledModelIds.filter((id): id is string => typeof id === 'string')
    : null
  const selectionVersion = typeof value.selectionVersion === 'number' ? value.selectionVersion : 0
  // 旧版本默认将未选状态写成 `[]`；首次读到时迁为 `null`，写回后凭 `selectionVersion` 保持幂等。
  const enabledModelIds = selectionVersion < QODER_SELECTION_VERSION && stored !== null && stored.length === 0
    ? null
    : stored
  return {
    ...parseRegionalSettingsBase(value, isQoderReasoningEffort),
    enabledModelIds,
    maxTokensOverrides: parseQoderMaxTokensOverrides(value.maxTokensOverrides),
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
    ...mergeRegionalSettingsBase(current, patch),
    maxTokensOverrides: patch.maxTokensOverrides !== undefined
      ? mergeQoderMaxTokensOverrides(current.maxTokensOverrides, patch.maxTokensOverrides)
      : current.maxTokensOverrides,
    checkinEnabled: patch.checkinEnabled !== undefined ? patch.checkinEnabled : current.checkinEnabled === true,
    checkinAutoClaim: patch.checkinAutoClaim !== undefined ? patch.checkinAutoClaim : current.checkinAutoClaim === true,
    sotaModelsRequireCredits: patch.sotaModelsRequireCredits !== undefined
      ? patch.sotaModelsRequireCredits
      : current.sotaModelsRequireCredits === true,
    // `null` 与 `[]` 都是真实值，仅 `undefined` 表示未传。
    enabledModelIds: patch.enabledModelIds !== undefined ? patch.enabledModelIds : current.enabledModelIds,
    selectionVersion: QODER_SELECTION_VERSION,
  }
}

/** 凭据旁边的原子 JSON 设置文件；`read()` 在路径锁内完成旧 `[]` → `null` 一次性迁移。 */
export class QoderModelSettingsStore
  extends RegionalModelSettingsStore<QoderModelSettings, QoderSettingsPatch> {
  constructor(filePath: string = modelSettingsPath()) {
    super({
      filePath,
      parse: parseQoderModelSettings,
      merge: mergeQoderSettings,
      prepareWrite: (settings) => ({ ...settings, selectionVersion: QODER_SELECTION_VERSION }),
      needsMigration: needsQoderSelectionMigration,
      verifyFailedMessage: () => t('qo.modelSettingsWriteFailed', { provider: 'Qoder' }),
    })
  }
}

/** 将模型偏好绑定到 DSH settings.register（可用时），否则回落到本地 JSON 文件。 */
export function registerQoderPreferenceStore(
  settings?: unknown,
  fallbackStore: QoderModelSettingsStore = new QoderModelSettingsStore(),
): QoderPreferenceStore {
  return createRegisteredPreferenceStore({
    settings,
    namespace: QODER_PREFERENCES_NAMESPACE,
    fallbackStore,
    initialFallback: defaultQoderModelSettings,
    schema: z.object({
      ...regionalSettingsSchemaBase(QODER_REASONING_EFFORTS),
      enabledModelIds: z.union([z.array(z.string()), z.const(null)]).default(null),
      maxTokensOverrides: z.dict(z.number()).default({}),
      // 签到、自动领取、SOTA 保护默认关闭；selectionVersion 默认 0 以触发旧文档迁移。
      checkinEnabled: z.boolean().default(false),
      checkinAutoClaim: z.boolean().default(false),
      sotaModelsRequireCredits: z.boolean().default(false),
      selectionVersion: z.number().default(0),
    }),
    readStatus: parseQoderModelSettings,
    merge: mergeQoderSettings,
    toScopeUpdate: (normalized) => ({
      enabled: normalized.enabled !== false,
      enabledModelIds: normalized.enabledModelIds,
      contextWindowOverrides: normalized.contextWindowOverrides,
      maxTokensOverrides: normalized.maxTokensOverrides,
      defaultReasoningEffort: normalized.defaultReasoningEffort,
      selectedAccountId: normalized.selectedAccountId,
      checkinEnabled: normalized.checkinEnabled,
      checkinAutoClaim: normalized.checkinAutoClaim,
      sotaModelsRequireCredits: normalized.sotaModelsRequireCredits,
      selectionVersion: QODER_SELECTION_VERSION,
    }),
  })
}

export { listModelIds }
