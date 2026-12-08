/** 凭据静态、永不过期、永不刷新；本插件只持有副本。 */

import z from '@deepseek-ai/schemastery'
import { isRecord } from '../../common/json-utils.ts'
import { t } from '../../common/i18n/index.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import {
  VerifiedCredentialStore,
  describePlatformCredentialPath,
} from '../../infra/storage/platform-token-store.ts'
import { createRegisteredPreferenceStore } from '../../common/settings-compat.ts'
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
import type { StepCodeProfile, StepCodeReasoningEffort } from '../../../shared/step-code-contracts.ts'
import {
  STEP_CODE_AUTO_CLAIM_CAMPAIGNS_DEFAULT,
  STEP_CODE_CACHE_REQUEST_PARAMS_DEFAULT,
  STEP_CODE_REASONING_EFFORTS,
  isStepCodeReasoningEffort,
} from '../../../shared/step-code-contracts.ts'
import { DEFAULT_VISIBLE_MODEL_IDS, listModelIds } from './model-catalog.ts'
import { PROVIDER_ID, STATIC_EXPIRES_AT, normalizeProfile } from './types.ts'

export const STEP_CODE_PREFERENCES_NAMESPACE = 'dsh-step-code'

/** 凭据来源：`browser` 云端轮询登录、`manual` 手动粘贴 Key、`adopt` 本机 stepcode 快照。 */
export type StepCodeCredentialOrigin = 'browser' | 'manual' | 'adopt'

export const STEPCODE_CREDENTIAL_SOURCE = 'stepcode-client'

/** 可服务请求的 Step 凭据（`apiKey` 仅存 host 侧，区域与端点由 `profile` 唯一决定）。 */
export interface StepCodeCredentials {
  apiKey: string
  origin: StepCodeCredentialOrigin
  profile: StepCodeProfile
  uid: string | null
  accountName: string | null
  authenticatedAt: number
  /** adopt 判别式，跨重启阻止对外部登录态执行写操作。 */
  adopted?: true
  source?: typeof STEPCODE_CREDENTIAL_SOURCE
  sourcePath?: string
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  return optionalTypedString(record, key, (field) => t('sc.credentialFieldInvalid', { provider: 'Step Code', key: field }))
}

function isOrigin(value: unknown): value is StepCodeCredentialOrigin {
  return value === 'browser' || value === 'manual' || value === 'adopt'
}

/** 校验并归一化落盘凭据；缺 `apiKey` 或无效 `profile` 直接拒绝，防止跨区误发请求。 */
export function parseStepCodeCredentials(value: unknown): StepCodeCredentials {
  if (!isRecord(value)) throw new Error(t('sc.credentialPayloadInvalid', { provider: 'Step Code' }))
  const apiKey = nonEmptyString(value.apiKey)
  if (apiKey === undefined) throw new Error(t('sc.credentialNoApiKey', { provider: 'Step Code' }))
  const profile = normalizeProfile(value.profile)
  if (profile === undefined) throw new Error(t('sc.credentialProfileInvalid', { provider: 'Step Code' }))

  const origin = isOrigin(value.origin)
    ? value.origin
    : isAdoptedSnapshot(value, STEPCODE_CREDENTIAL_SOURCE) ? 'adopt' : 'browser'
  const credentials: StepCodeCredentials = {
    apiKey,
    origin,
    profile,
    uid: optionalString(value, 'uid') ?? null,
    accountName: optionalString(value, 'accountName') ?? null,
    authenticatedAt: finiteNumber(value.authenticatedAt) ?? 0,
  }
  if (origin === 'adopt') {
    attachAdoptMetadata(credentials, STEPCODE_CREDENTIAL_SOURCE, optionalString(value, 'sourcePath'))
  }
  return credentials
}

/** 一份凭据是不是 adopt 快照（直接读取落盘对象字段以跨重启生效）。 */
export function isAdoptedStepCodeCredential(credentials: StepCodeCredentials): boolean {
  return isAdoptedSnapshot(credentials as unknown as Record<string, unknown>, STEPCODE_CREDENTIAL_SOURCE)
}

/** 凭据本地永不过期；上游撤销通过鉴权失败路径标记。 */
export function stepCodeCredentialsExpireAt(_credentials: StepCodeCredentials): number {
  return STATIC_EXPIRES_AT
}

/** 显式声明静态凭据永不刷新，供号池 `needsRefresh` 钩子断言。 */
export function stepCodeCredentialsNeedRefresh(_credentials: StepCodeCredentials, _now: number): boolean {
  return false
}

/** 浏览器登录换到的凭据 → 落盘形态。 */
export function credentialsFromLogin(input: {
  apiKey: string
  profile: StepCodeProfile
  uid?: string | null
  accountName?: string | null
}): StepCodeCredentials {
  return {
    apiKey: input.apiKey,
    origin: 'browser',
    profile: input.profile,
    uid: input.uid ?? null,
    accountName: input.accountName ?? null,
    authenticatedAt: Date.now(),
  }
}

export function credentialsFromApiKey(input: {
  apiKey: string
  profile: StepCodeProfile
}): StepCodeCredentials {
  return {
    apiKey: input.apiKey,
    origin: 'manual',
    profile: input.profile,
    uid: null,
    accountName: null,
    authenticatedAt: Date.now(),
  }
}

/** adopt 快照 → 落盘形态，持久化判别式以保证跨重启只读。 */
export function credentialsFromAdopt(input: {
  apiKey: string
  profile: StepCodeProfile
  uid?: string | null
  sourcePath: string
}): StepCodeCredentials {
  return {
    apiKey: input.apiKey,
    origin: 'adopt',
    profile: input.profile,
    uid: input.uid ?? null,
    accountName: null,
    authenticatedAt: Date.now(),
    adopted: true,
    source: STEPCODE_CREDENTIAL_SOURCE,
    sourcePath: input.sourcePath,
  }
}

/** 凭据文件路径（本线路自己拥有；号池把主账号镜像到这里）。 */
export function credentialPath(): string {
  return storageFilePath('step-code-credentials.json')
}

export function modelSettingsPath(): string {
  return storageFilePath('step-code-models.json')
}

/** 额度凭据路径：与长期线路 Key 分开存储，删除额度会话不影响线路登录态。 */
export function quotaCredentialPath(): string {
  return storageFilePath('step-code-quota-credential.json')
}

/** 加密凭据存储（DPAPI / Keychain / Secret Service），按路径串行并回读校验。 */
export class StepCodeCredentialStore extends VerifiedCredentialStore<StepCodeCredentials> {
  constructor(filePath: string = credentialPath(), backend?: CredentialStore<StepCodeCredentials>) {
    super({
      filePath,
      service: PROVIDER_ID,
      parse: parseStepCodeCredentials,
      unsupportedMessage: () => t('sc.storeUnsupportedPlatform', { label: 'Step Code' }),
      verifyFailedMessage: () => t('sc.encryptedWriteVerifyFailed', { provider: 'Step Code' }),
      backend,
    })
  }
}

/** 开发者中心额度会话凭据（`deviceId` 必须与 token 的 `device_id` claim 一致）。 */
export interface StepCodeQuotaCredential {
  token: string
  /** `Oasis-Webid`：必须与 token 的 `device_id` claim 一致。 */
  deviceId: string
  account: string | null
  source: 'auto' | 'manual'
  expiresAt: number | null
}

/** 校验并归一化落盘的额度凭据；缺 token 或 deviceId 一律拒绝。 */
export function parseStepCodeQuotaCredential(value: unknown): StepCodeQuotaCredential {
  if (!isRecord(value)) throw new Error(t('sc.quotaCredentialPayloadInvalid', { provider: 'Step Code' }))
  const token = nonEmptyString(value.token)
  if (token === undefined) throw new Error(t('sc.quotaCredentialNoToken', { provider: 'Step Code' }))
  const deviceId = nonEmptyString(value.deviceId)
  if (deviceId === undefined) throw new Error(t('sc.quotaCredentialNoDeviceId', { provider: 'Step Code' }))
  return {
    token,
    deviceId,
    account: optionalString(value, 'account') ?? null,
    source: value.source === 'auto' ? 'auto' : 'manual',
    expiresAt: finiteNumber(value.expiresAt) ?? null,
  }
}

/** 额度凭据加密存储（与线路凭据分开存放，展示路径保留 `/quota/` 分段）。 */
export class StepCodeQuotaCredentialStore extends VerifiedCredentialStore<StepCodeQuotaCredential> {
  constructor(filePath: string = quotaCredentialPath()) {
    super({
      filePath,
      service: PROVIDER_ID,
      parse: parseStepCodeQuotaCredential,
      unsupportedMessage: () => t('sc.storeUnsupportedPlatform', { label: 'Step Code 额度' }),
      verifyFailedMessage: () => t('sc.quotaCredentialWriteVerifyFailed', { provider: 'Step Code' }),
    })
  }

  override path(): string {
    return describePlatformCredentialPath(this.filePath, PROVIDER_ID + '/quota')
  }
}

export interface StepCodeModelSettings extends RegionalModelSettingsBase<StepCodeReasoningEffort> {
  /** 用户勾选的模型 id；缺省或空数组表示不过滤（全选）。 */
  enabledModelIds?: string[]
  cacheRequestParams: boolean
  autoClaimCampaigns: boolean
}

export interface StepCodeSettingsPatch extends RegionalSettingsPatchBase<StepCodeReasoningEffort> {
  enabledModelIds?: string[]
  cacheRequestParams?: boolean
  autoClaimCampaigns?: boolean
}

export interface StepCodePreferenceStore
  extends RegionalPreferenceStore<StepCodeModelSettings, StepCodeSettingsPatch> {}

const DEFAULT_ENABLED_MODEL_IDS: string[] = [...DEFAULT_VISIBLE_MODEL_IDS]

/** 一次全新安装的设置：全开、无过滤、无覆盖、无指定账号、缓存参数不发。 */
export function defaultStepCodeModelSettings(): StepCodeModelSettings {
  return {
    enabled: true,
    enabledModelIds: [...DEFAULT_ENABLED_MODEL_IDS],
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    selectedAccountId: null,
    cacheRequestParams: STEP_CODE_CACHE_REQUEST_PARAMS_DEFAULT,
    autoClaimCampaigns: STEP_CODE_AUTO_CLAIM_CAMPAIGNS_DEFAULT,
  }
}

/** 归一化解析后的设置文档；不抛错以免损坏文件阻断线路启动。 */
export function parseStepCodeModelSettings(value: unknown): StepCodeModelSettings {
  if (!isRecord(value)) return defaultStepCodeModelSettings()
  const enabledModelIds = Array.isArray(value.enabledModelIds)
    ? value.enabledModelIds.filter((id): id is string => typeof id === 'string')
    : [...DEFAULT_ENABLED_MODEL_IDS]
  return {
    ...parseRegionalSettingsBase(value, isStepCodeReasoningEffort),
    enabledModelIds,
    // 仅显式 true 才开启缓存参数与自动领取。
    cacheRequestParams: value.cacheRequestParams === true,
    autoClaimCampaigns: value.autoClaimCampaigns === true,
  }
}

export function mergeStepCodeSettings(
  current: StepCodeModelSettings,
  patch: StepCodeSettingsPatch,
): StepCodeModelSettings {
  return {
    ...mergeRegionalSettingsBase(current, patch),
    // 空数组是有效值（不过滤），不可用 `??` 忽略或视作未传。
    enabledModelIds: patch.enabledModelIds !== undefined ? patch.enabledModelIds : current.enabledModelIds,
    cacheRequestParams: patch.cacheRequestParams !== undefined ? patch.cacheRequestParams : current.cacheRequestParams === true,
    autoClaimCampaigns: patch.autoClaimCampaigns !== undefined ? patch.autoClaimCampaigns : current.autoClaimCampaigns === true,
  }
}

/** 凭据旁边的原子 JSON 设置文件，按路径串行并回读校验。 */
export class StepCodeModelSettingsStore
  extends RegionalModelSettingsStore<StepCodeModelSettings, StepCodeSettingsPatch> {
  constructor(filePath: string = modelSettingsPath()) {
    super({
      filePath,
      parse: parseStepCodeModelSettings,
      merge: mergeStepCodeSettings,
      verifyFailedMessage: () => t('sc.modelSettingsWriteFailed', { provider: 'Step Code' }),
    })
  }
}

/** 将模型偏好绑定到 DSH settings.register（可用时），否则回落到本地 JSON 文件。 */
export function registerStepCodePreferenceStore(
  settings?: unknown,
  fallbackStore: StepCodeModelSettingsStore = new StepCodeModelSettingsStore(),
): StepCodePreferenceStore {
  return createRegisteredPreferenceStore({
    settings,
    namespace: STEP_CODE_PREFERENCES_NAMESPACE,
    fallbackStore,
    initialFallback: defaultStepCodeModelSettings,
    schema: z.object({
      ...regionalSettingsSchemaBase(STEP_CODE_REASONING_EFFORTS),
      // 刻意不给 .default()：缺省归一化成 []，而 [] 与「不过滤」同义。
      enabledModelIds: z.array(z.string()),
      cacheRequestParams: z.boolean().default(STEP_CODE_CACHE_REQUEST_PARAMS_DEFAULT),
      autoClaimCampaigns: z.boolean().default(STEP_CODE_AUTO_CLAIM_CAMPAIGNS_DEFAULT),
    }),
    readStatus: (raw) => {
      const value = raw as {
        enabled?: boolean
        enabledModelIds?: string[]
        contextWindowOverrides: Record<string, number>
        defaultReasoningEffort: StepCodeReasoningEffort | null
        selectedAccountId: string | null
        cacheRequestParams?: boolean
        autoClaimCampaigns?: boolean
      }
      const next: StepCodeModelSettings = {
        enabled: value.enabled !== false,
        contextWindowOverrides: value.contextWindowOverrides,
        defaultReasoningEffort: isStepCodeReasoningEffort(value.defaultReasoningEffort) ? value.defaultReasoningEffort : null,
        selectedAccountId: value.selectedAccountId ?? null,
        cacheRequestParams: value.cacheRequestParams === true,
        autoClaimCampaigns: value.autoClaimCampaigns === true,
      }
      if (Array.isArray(value.enabledModelIds) && value.enabledModelIds.length > 0) {
        next.enabledModelIds = value.enabledModelIds
      }
      return next
    },
    merge: mergeStepCodeSettings,
    toScopeUpdate: (normalized) => ({
      enabled: normalized.enabled !== false,
      enabledModelIds: normalized.enabledModelIds ?? [],
      contextWindowOverrides: normalized.contextWindowOverrides,
      defaultReasoningEffort: normalized.defaultReasoningEffort,
      selectedAccountId: normalized.selectedAccountId,
      cacheRequestParams: normalized.cacheRequestParams === true,
      autoClaimCampaigns: normalized.autoClaimCampaigns === true,
    }),
  })
}

export { listModelIds }
