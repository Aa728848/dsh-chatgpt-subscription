/** 本线路自持凭据；adopt 账号不可刷新，浏览器账号可重跑兑换链。 */

import fs from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import z from '@deepseek-ai/schemastery'
import { isRecord } from '../../common/json-utils.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import {
  createPlatformCredentialStore,
  describePlatformCredentialPath,
  serializePathOperation,
} from '../../infra/storage/platform-token-store.ts'
import { createRegisteredPreferenceStore } from '../../common/settings-compat.ts'
import { mergeContextWindowOverrides } from '../../common/context-window-overrides.ts'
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
import type { GlmReasoningEffort, GlmRegion } from '../../../shared/glm-coding-plan-contracts.ts'
import { GLM_REASONING_EFFORTS, isGlmAllowanceKind } from '../../../shared/glm-coding-plan-contracts.ts'
import {
  DEFAULT_VISIBLE_MODEL_IDS,
  canonicalGlmModelIds,
  canonicalGlmModelOverrideKeys,
  listModelIds,
} from './model-catalog.ts'
import { PROVIDER_ID, isGlmReasoningEffort } from './types.ts'
import { ZCODE_CREDENTIAL_SOURCE, type GlmAdoptedCredential } from './adopt.ts'
import type { GlmCliCredentials } from './oauth.ts'
import type { GlmCodingPlanKey } from './exchange.ts'

export const GLM_CODING_PLAN_PREFERENCES_NAMESPACE = 'dsh-glm-coding-plan'

/** 凭据来源与凭据同存，决定号池是否允许对它执行刷新/写操作。 */
export type GlmCodingPlanCredentialOrigin = 'browser' | 'adopt'

/**
 * 可服务请求的 Coding Plan 凭据。模型面以 Bearer / x-api-key 发送 `codingPlan.codingPlanKey`，
 * 配额面将其裸放在 `authorization` 头中。
 */
export interface GlmCodingPlanCredentials {
  codingPlan: GlmCodingPlanKey
  origin: GlmCodingPlanCredentialOrigin
  /** OAuth access_token：重新兑换 Coding Plan Key 的唯一输入。 */
  accessToken: string
  refreshToken: string | null
  userId: string | null
  email: string | null
  displayName: string | null
  authenticatedAt: number
  /** adopt 判别式，跨重启阻止对外部登录态执行刷新。 */
  adopted?: true
  source?: typeof ZCODE_CREDENTIAL_SOURCE
  sourcePath?: string
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  return optionalTypedString(record, key, (field) => 'GLM 凭据字段无效：' + field)
}

function isRegion(value: unknown): value is GlmRegion {
  return value === 'cn' || value === 'intl'
}

/** 校验并归一化落盘凭据；缺失必填字段时直接拒绝而非编造默认值。 */
export function parseGlmCodingPlanCredentials(value: unknown): GlmCodingPlanCredentials {
  if (!isRecord(value)) throw new Error('GLM 凭据载荷无效')
  const plan = isRecord(value.codingPlan) ? value.codingPlan : undefined
  if (plan === undefined) throw new Error('GLM 凭据缺少兑换链产物')
  const codingPlanKey = nonEmptyString(plan.codingPlanKey)
  if (codingPlanKey === undefined) throw new Error('GLM 凭据缺少 Coding Plan Key')
  const region = isRegion(plan.region) ? plan.region : undefined
  if (region === undefined) throw new Error('GLM 凭据的区域无效')

  const credentials: GlmCodingPlanCredentials = {
    codingPlan: {
      region,
      codingPlanKey,
      apiKeyId: nonEmptyString(plan.apiKeyId) ?? '',
      secretKey: nonEmptyString(plan.secretKey) ?? '',
      keyName: nonEmptyString(plan.keyName) ?? '',
      keyCreated: plan.keyCreated === true,
      organizationId: nonEmptyString(plan.organizationId) ?? '',
      projectId: nonEmptyString(plan.projectId) ?? '',
      accountName: nonEmptyString(plan.accountName) ?? null,
      // 国区没有业务 JWT 这一层，保持可空。
      bizToken: nonEmptyString(plan.bizToken) ?? null,
      bizTokenExpiresAt: finiteNumber(plan.bizTokenExpiresAt) ?? null,
      planLevel: nonEmptyString(plan.planLevel) ?? null,
      // 缺失时记为 unknown 而非猜测 'plan'，避免向免费额度用户谎报付费套餐。
      allowance: isGlmAllowanceKind(plan.allowance) ? plan.allowance : 'unknown',
    },
    origin: isAdoptedSnapshot(value, ZCODE_CREDENTIAL_SOURCE) ? 'adopt' : 'browser',
    accessToken: nonEmptyString(value.accessToken) ?? '',
    refreshToken: optionalString(value, 'refreshToken') ?? null,
    userId: optionalString(value, 'userId') ?? null,
    email: optionalString(value, 'email') ?? null,
    displayName: optionalString(value, 'displayName') ?? null,
    authenticatedAt: finiteNumber(value.authenticatedAt) ?? 0,
  }
  if (credentials.origin === 'adopt') {
    attachAdoptMetadata(credentials, ZCODE_CREDENTIAL_SOURCE, optionalString(value, 'sourcePath'))
  }
  return credentials
}

/** 一份凭据是不是 adopt 快照（号池据此拒绝刷新它）。 */
export function isAdoptedCredential(credentials: GlmCodingPlanCredentials): boolean {
  return isAdoptedSnapshot(credentials as unknown as Record<string, unknown>, ZCODE_CREDENTIAL_SOURCE)
}

/** 浏览器登录的凭据 → 落盘形态。 */
export function credentialsFromCliLogin(
  session: GlmCliCredentials,
  codingPlan: GlmCodingPlanKey,
): GlmCodingPlanCredentials {
  return {
    codingPlan,
    origin: 'browser',
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
    userId: session.userId,
    email: session.email,
    displayName: session.displayName,
    authenticatedAt: session.authenticatedAt,
  }
}

/** adopt 来的凭据 → 落盘形态，持久化判别式以保证跨重启永不可刷新。 */
export function credentialsFromAdopt(adopted: GlmAdoptedCredential): GlmCodingPlanCredentials {
  return {
    codingPlan: adopted.codingPlan,
    origin: 'adopt',
    accessToken: adopted.accessToken,
    refreshToken: adopted.refreshToken,
    userId: adopted.userId,
    email: adopted.email,
    displayName: adopted.displayName,
    authenticatedAt: adopted.authenticatedAt,
    adopted: true,
    source: ZCODE_CREDENTIAL_SOURCE,
    sourcePath: adopted.sourcePath,
  }
}

/** 凭据文件路径（本线路自己拥有；号池把主账号镜像到这里）。 */
export function credentialPath(): string {
  return storageFilePath('glm-coding-plan-credentials.json')
}

export function modelSettingsPath(): string {
  return storageFilePath('glm-coding-plan-models.json')
}

/**
 * 加密凭据存储；旧明文 JSON 仅作一次性迁移来源，读回加密值并校验后立即删除。
 */
export class GlmCodingPlanCredentialStore {
  // 显式声明而不是构造函数参数属性：Node 的类型擦除加载器不接受参数属性。
  private readonly filePath: string
  private readonly backend: CredentialStore<GlmCodingPlanCredentials>

  constructor(filePath: string = credentialPath(), backend?: CredentialStore<GlmCodingPlanCredentials>) {
    this.filePath = filePath
    this.backend = backend ?? createPlatformCredentialStore({
      filePath,
      service: PROVIDER_ID,
      parse: parseGlmCodingPlanCredentials,
      unsupportedMessage: 'GLM（ZCode 账号）凭据存储只支持 Windows、macOS 或 Linux。',
    })
  }

  path(): string {
    return describePlatformCredentialPath(this.filePath, PROVIDER_ID)
  }

  private async removeLegacy(): Promise<void> {
    try {
      await fs.unlink(this.filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error('GLM 旧明文凭据清理失败')
      }
    }
  }

  private async saveVerified(credentials: GlmCodingPlanCredentials): Promise<void> {
    await this.backend.save(credentials)
    const restored = await this.backend.load()
    if (!isDeepStrictEqual(restored, credentials)) {
      throw new Error('GLM 加密凭据写入校验失败')
    }
    await this.removeLegacy()
  }

  read(): Promise<GlmCodingPlanCredentials | null> {
    return serializePathOperation(this.filePath, async () => {
      // 损坏或被锁的安全存储绝不回落成过期明文。
      const current = await this.backend.load()
      if (current !== null) {
        await this.removeLegacy()
        return current
      }
      let legacy: string
      try {
        const stats = await fs.lstat(this.filePath)
        if (!stats.isFile() || stats.isSymbolicLink()) throw new Error('Invalid credential file')
        if (process.getuid && stats.uid !== process.getuid()) throw new Error('Invalid credential owner')
        if (process.platform !== 'win32') await fs.chmod(this.filePath, 0o600)
        legacy = await fs.readFile(this.filePath, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw new Error('GLM 旧明文凭据读取失败')
      }
      let credentials: GlmCodingPlanCredentials
      try {
        credentials = parseGlmCodingPlanCredentials(JSON.parse(legacy) as unknown)
      } catch {
        throw new Error('GLM 旧明文凭据载荷无效')
      }
      await this.saveVerified(credentials)
      return credentials
    })
  }

  write(credentials: GlmCodingPlanCredentials): Promise<void> {
    return serializePathOperation(this.filePath, () => this.saveVerified(parseGlmCodingPlanCredentials(credentials)))
  }

  delete(): Promise<void> {
    return serializePathOperation(this.filePath, async () => {
      await this.removeLegacy()
      await this.backend.clear()
    })
  }
}

export interface GlmCodingPlanModelSettings extends RegionalModelSettingsBase<GlmReasoningEffort> {
  enabledModelIds: string[]
}

export interface GlmCodingPlanSettingsPatch extends RegionalSettingsPatchBase<GlmReasoningEffort> {
  enabledModelIds?: string[]
}

export interface GlmCodingPlanPreferenceStore
  extends RegionalPreferenceStore<GlmCodingPlanModelSettings, GlmCodingPlanSettingsPatch> {}

const DEFAULT_ENABLED_MODEL_IDS: string[] = [...DEFAULT_VISIBLE_MODEL_IDS]

function defaultGlmCodingPlanSettings(): GlmCodingPlanModelSettings {
  return {
    enabled: true,
    enabledModelIds: [...DEFAULT_ENABLED_MODEL_IDS],
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    selectedAccountId: null,
  }
}

/** 归一化解析后的设置文档；不抛错以免损坏文件阻断线路启动。 */
function parseGlmCodingPlanModelSettings(value: unknown): GlmCodingPlanModelSettings {
  if (!isRecord(value)) return defaultGlmCodingPlanSettings()
  const base = parseRegionalSettingsBase(value, isGlmReasoningEffort)
  const enabledModelIds = Array.isArray(value.enabledModelIds)
    ? canonicalGlmModelIds(value.enabledModelIds.filter((id): id is string => typeof id === 'string'))
    : [...DEFAULT_ENABLED_MODEL_IDS]
  return {
    ...base,
    enabledModelIds,
    contextWindowOverrides: canonicalGlmModelOverrideKeys(base.contextWindowOverrides),
  }
}

export function mergeGlmCodingPlanSettings(
  current: GlmCodingPlanModelSettings,
  patch: GlmCodingPlanSettingsPatch,
): GlmCodingPlanModelSettings {
  const currentOverrides = canonicalGlmModelOverrideKeys(current.contextWindowOverrides)
  const patchOverrides = patch.contextWindowOverrides === undefined
    ? undefined
    : canonicalGlmModelOverrideKeys(patch.contextWindowOverrides)
  return {
    ...mergeRegionalSettingsBase(current, patch),
    enabledModelIds: canonicalGlmModelIds(patch.enabledModelIds ?? current.enabledModelIds),
    contextWindowOverrides: patchOverrides !== undefined
      ? canonicalGlmModelOverrideKeys(mergeContextWindowOverrides(currentOverrides, patchOverrides))
      : currentOverrides,
  }
}

/** 凭据旁边的原子 JSON 设置文件，写前归一化并回读校验。 */
export class GlmCodingPlanModelSettingsStore
  extends RegionalModelSettingsStore<GlmCodingPlanModelSettings, GlmCodingPlanSettingsPatch> {
  constructor(filePath: string = modelSettingsPath()) {
    super({
      filePath,
      parse: parseGlmCodingPlanModelSettings,
      merge: mergeGlmCodingPlanSettings,
      prepareWrite: parseGlmCodingPlanModelSettings,
      verifyFailedMessage: () => 'GLM 模型设置写入失败：落盘的选择与刚写入的不一致',
    })
  }
}

/** 将模型偏好绑定到 DSH settings.register（可用时），否则回落到本地 JSON 文件。 */
export function registerGlmCodingPlanPreferenceStore(
  settings?: unknown,
  fallbackStore: GlmCodingPlanModelSettingsStore = new GlmCodingPlanModelSettingsStore(),
): GlmCodingPlanPreferenceStore {
  return createRegisteredPreferenceStore({
    settings,
    namespace: GLM_CODING_PLAN_PREFERENCES_NAMESPACE,
    fallbackStore,
    initialFallback: defaultGlmCodingPlanSettings,
    schema: z.object({
      ...regionalSettingsSchemaBase(GLM_REASONING_EFFORTS),
      enabledModelIds: z.array(z.string()).default([...DEFAULT_ENABLED_MODEL_IDS]),
    }),
    readStatus: parseGlmCodingPlanModelSettings,
    merge: mergeGlmCodingPlanSettings,
  })
}

export { listModelIds }
