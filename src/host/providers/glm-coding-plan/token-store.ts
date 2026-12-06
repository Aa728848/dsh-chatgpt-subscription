
/** 本线路自持凭据；adopt 账号不可刷新，浏览器账号可重跑兑换链。 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import z from '@deepseek-ai/schemastery'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import { WindowsDpapiCredentialStore } from '../../infra/storage/token-store-windows.ts'
import { MacKeychainCredentialStore } from '../../infra/storage/token-store-macos.ts'
import { SecretServiceCredentialStore } from '../../infra/storage/credential-store-secret-service.ts'
import { dshHomeDir } from '../../common/home.ts'
import { hasRegister, resolveSettingsNamespace, type SettingsScope } from '../../common/settings-compat.ts'
import { mergeContextWindowOverrides, type ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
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

/**
 * 这份凭据是「登进来的」还是「捡回来的」。
 *
 * 它不是一个偏好设置：它决定号池敢不敢对这份凭据动任何写操作，所以与凭据同生共死。
 */
export type GlmCodingPlanCredentialOrigin = 'browser' | 'adopt'

/**
 * 一份可服务请求的 Coding Plan 凭据。
 * 真正发请求用的是 `codingPlan.codingPlanKey`（`{apiKeyId}.{secretKey}`）：模型面把它
 * 放进 Bearer / x-api-key，配额面把它**裸着**放进 authorization（两种写法的证据见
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

  // --- adopt 判别式：浏览器登录来的凭据没有这三个字段 ------------------------
  /**
   * 判别式，取字面量 `true`。`isAdoptedZcodeCredential()` 读的就是它加上 `source` 与
   * `codingPlan`；一个布尔比一句注释更难被忽略，而这条判断一旦失效就是一次越权刷新。
   */
  adopted?: true
  source?: typeof ZCODE_CREDENTIAL_SOURCE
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
  if (typeof value !== 'string') throw new Error('GLM 凭据字段无效：' + key)
  return value
}

function isRegion(value: unknown): value is GlmRegion {
  return value === 'cn' || value === 'intl'
}

/**
 * 校验并归一化一份落盘的凭据。
 *
 * 缺的字段一律拒绝而不是补默认值：缺 `codingPlanKey` 的凭据发出去一定是一次 401，
 * 而「给它编一个失效时刻」只会让号池相信它还能用。
 */
export function parseGlmCodingPlanCredentials(value: unknown): GlmCodingPlanCredentials {
  if (!isRecord(value)) throw new Error('GLM 凭据载荷无效')
  const plan = isRecord(value.codingPlan) ? value.codingPlan : undefined
  if (plan === undefined) throw new Error('GLM 凭据缺少兑换链产物')
  const codingPlanKey = asString(plan.codingPlanKey)
  if (codingPlanKey === undefined) throw new Error('GLM 凭据缺少 Coding Plan Key')
  const region = isRegion(plan.region) ? plan.region : undefined
  if (region === undefined) throw new Error('GLM 凭据的区域无效')
  const authenticatedAt = asFiniteNumber(value.authenticatedAt) ?? 0

  const credentials: GlmCodingPlanCredentials = {
    codingPlan: {
      region,
      codingPlanKey,
      apiKeyId: asString(plan.apiKeyId) ?? '',
      secretKey: asString(plan.secretKey) ?? '',
      keyName: asString(plan.keyName) ?? '',
      keyCreated: plan.keyCreated === true,
      organizationId: asString(plan.organizationId) ?? '',
      projectId: asString(plan.projectId) ?? '',
      accountName: asString(plan.accountName) ?? null,
      // 国区没有业务 JWT 这一层，落盘时不要假设它存在（任务书接线要点）。
      bizToken: asString(plan.bizToken) ?? null,
      bizTokenExpiresAt: asFiniteNumber(plan.bizTokenExpiresAt) ?? null,
      planLevel: asString(plan.planLevel) ?? null,
      // 额度类型是**后加的**字段：旧凭据文件里没有它，缺省补成 unknown（= 分不出来），
      // 而不是猜成 'plan'。猜错的后果是给一个免费额度用户谎报付费套餐。
      allowance: isGlmAllowanceKind(plan.allowance) ? plan.allowance : 'unknown',
    },
    origin: isAdoptedSnapshot(value) ? 'adopt' : 'browser',
    accessToken: asString(value.accessToken) ?? '',
    refreshToken: optionalString(value, 'refreshToken') ?? null,
    userId: optionalString(value, 'userId') ?? null,
    email: optionalString(value, 'email') ?? null,
    displayName: optionalString(value, 'displayName') ?? null,
    authenticatedAt,
  }
  if (credentials.origin === 'adopt') {
    credentials.adopted = true
    credentials.source = ZCODE_CREDENTIAL_SOURCE
    const sourcePath = optionalString(value, 'sourcePath')
    if (sourcePath !== undefined) credentials.sourcePath = sourcePath
  }
  return credentials
}

function isAdoptedSnapshot(value: Record<string, unknown>): boolean {
  return value.adopted === true && value.source === ZCODE_CREDENTIAL_SOURCE
}

/** 一份凭据是不是 adopt 快照（号池据此拒绝刷新它）。 */
export function isAdoptedCredential(credentials: GlmCodingPlanCredentials): boolean {
  return isAdoptedSnapshot(credentials as unknown as Record<string, unknown>)
}

/**
 * 浏览器登录的凭据 → 落盘形态。
 *
 * 兑换链已经跑完并验过活，这里只做形状转换。登录的部署与兑换的部署必须一致：
 * 区域是凭据的属性，而 `codingPlan.region` 记的是兑换那一侧的事实。
 */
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

/**
 * adopt 来的凭据 → 落盘形态。
 *
 * 判别式与 `sourcePath` 一并写入，让 `isAdoptedZcodeCredential()` 在**任何一次读回**之后
 * 仍然给出同一个答案——这是「永不可刷新」能跨重启成立的全部原因。
 */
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
  return path.join(dshHomeDir(), 'storages', 'glm-coding-plan-credentials.json')
}

export function modelSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'glm-coding-plan-models.json')
}

function credentialAccount(filePath: string): string {
  return createHash('sha256').update(path.resolve(filePath)).digest('hex')
}

function createCredentialBackend(filePath: string): CredentialStore<GlmCodingPlanCredentials> {
  if (process.platform === 'win32') {
    return new WindowsDpapiCredentialStore(filePath + '.dpapi', parseGlmCodingPlanCredentials)
  }
  if (process.platform === 'darwin') {
    return new MacKeychainCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseGlmCodingPlanCredentials)
  }
  if (process.platform === 'linux') {
    return new SecretServiceCredentialStore(PROVIDER_ID, credentialAccount(filePath), parseGlmCodingPlanCredentials)
  }
  throw new Error('GLM（ZCode 账号）凭据存储只支持 Windows、macOS 或 Linux。')
}

// 登录、配额读与适配器流共享同一条落盘顺序。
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
 * 加密凭据存储；明文 JSON 只是迁移来源。
 *
 * 与 kimi-code 同构：读回加密值之后立刻删掉明文（一份别的进程能读到的凭据副本不该留着），
 * 写入之后回读比对，避免「写成功了但下一次启动读到的是别的东西」。
 */
export class GlmCodingPlanCredentialStore {
  // 显式声明而不是构造函数参数属性：Node 的类型擦除加载器不接受参数属性。
  private readonly filePath: string
  private readonly backend: CredentialStore<GlmCodingPlanCredentials>

  constructor(filePath: string = credentialPath(), backend?: CredentialStore<GlmCodingPlanCredentials>) {
    this.filePath = filePath
    this.backend = backend ?? createCredentialBackend(filePath)
  }

  path(): string {
    if (process.platform === 'win32') return this.filePath + '.dpapi'
    const kind = process.platform === 'darwin' ? 'Keychain' : 'Secret Service'
    return kind + ': ' + PROVIDER_ID + '/' + credentialAccount(this.filePath)
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    return serialize(this.filePath, operation)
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
    return this.serialize(async () => {
      // 损坏 / 被锁的安全存储绝不回落成过期明文。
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
    return this.serialize(() => this.saveVerified(parseGlmCodingPlanCredentials(credentials)))
  }

  delete(): Promise<void> {
    return this.serialize(async () => {
      await this.removeLegacy()
      await this.backend.clear()
    })
  }
}

/**
 * 本线路设置文档里**用户自己**的那一半。
 *
 * 随包目录 `GLM_MODEL_CATALOG` 刻意不存：它跟着代码走，存一份副本会让一个落后一个
 * 版本的设置文件读到这份构建已经不再服务的模型列表。
 */
export interface GlmCodingPlanModelSettings {
  enabled?: boolean
  enabledModelIds: string[]
  contextWindowOverrides: Record<string, number>
  defaultReasoningEffort: GlmReasoningEffort | null
  selectedAccountId: string | null
}

/**
 * 一个设置补丁。
 *
 * `contextWindowOverrides` 是补丁而不是整张表：`null` 必须能作为一个**值**活下来，
 * 它是卡片上的「恢复目录默认」，删掉恰好一个键。
 */
export interface GlmCodingPlanSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: GlmReasoningEffort | null
  selectedAccountId?: string | null
}

/**
 * 路由与适配器共用的接缝。
 *
 * `status()` 同步：它在模型选择器查询与卡片轮询上被调用，两者都只需要一份快照；
 * 把它做成 promise 会让每一条热路径都去等一次磁盘读，而它的变化速度是人的速度。
 */
export interface GlmCodingPlanPreferenceStore {
  /**
   * 文件后端是异步预热的，所以 `status()` 在那次读落定之前先回答出厂默认值。
   * 启动时按偏好行动的一方必须先 await 它，否则它行动在默认值而不是用户的选择上。
   */
  ready(): Promise<void>
  status(): GlmCodingPlanModelSettings
  update(patch: GlmCodingPlanSettingsPatch): Promise<GlmCodingPlanModelSettings>
}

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

/**
 * 归一化一份解析出来的设置文档。
 *
 * 这里什么都不抛：它在启动和每次状态轮询上被读，手改过或降级过的文档必须降级成一份
 * 可用的选择，而不是让整条线路不可用。
 */
function parseGlmCodingPlanModelSettings(value: unknown): GlmCodingPlanModelSettings {
  if (!isRecord(value)) return defaultGlmCodingPlanSettings()
  const enabledModelIds = Array.isArray(value.enabledModelIds)
    ? canonicalGlmModelIds(value.enabledModelIds.filter((id): id is string => typeof id === 'string'))
    : [...DEFAULT_ENABLED_MODEL_IDS]
  const rawContextWindowOverrides: Record<string, number> = {}
  if (isRecord(value.contextWindowOverrides)) {
    for (const [modelId, raw] of Object.entries(value.contextWindowOverrides)) {
      // 非正数或非有限值被丢弃而不是夹到某个下限：它会让该模型上的每一次请求都按
      // 一个目录从未声明过的窗口来规划，而路由层本来就拒绝这种值——走到这里只可能是
      // 文件被手改过，回落目录默认才是诚实的修复。
      if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        rawContextWindowOverrides[modelId] = Math.floor(raw)
      }
    }
  }
  const contextWindowOverrides = canonicalGlmModelOverrideKeys(rawContextWindowOverrides)
  return {
    // 只有显式 false 才是关闭：键缺失是出厂状态，把它读成「关」会让一个从没碰过开关的
    enabled: value.enabled !== false,
    enabledModelIds,
    contextWindowOverrides,
    defaultReasoningEffort: isGlmReasoningEffort(value.defaultReasoningEffort)
      ? value.defaultReasoningEffort
      : null,
    selectedAccountId: asString(value.selectedAccountId) ?? null,
  }
}

/**
 * 把一个补丁应用到一份设置文档上。
 *
 * 合并逻辑住在两个 store 之外：register 后端必须用与文件后端**同一套**规则归一化 scope 的值，
 * 同一份逻辑写两遍就是两条存储路径第一次学到新字段时开始漂移的方式。
 */
export function mergeGlmCodingPlanSettings(
  current: GlmCodingPlanModelSettings,
  patch: GlmCodingPlanSettingsPatch,
): GlmCodingPlanModelSettings {
  const currentOverrides = canonicalGlmModelOverrideKeys(current.contextWindowOverrides)
  const patchOverrides = patch.contextWindowOverrides === undefined
    ? undefined
    : canonicalGlmModelOverrideKeys(patch.contextWindowOverrides)
  return {
    enabled: patch.enabled !== undefined ? patch.enabled : current.enabled !== false,
    enabledModelIds: canonicalGlmModelIds(patch.enabledModelIds ?? current.enabledModelIds),
    contextWindowOverrides: patchOverrides !== undefined
      ? canonicalGlmModelOverrideKeys(mergeContextWindowOverrides(currentOverrides, patchOverrides))
      : currentOverrides,
    defaultReasoningEffort: patch.defaultReasoningEffort !== undefined
      ? patch.defaultReasoningEffort
      : current.defaultReasoningEffort,
    selectedAccountId: patch.selectedAccountId !== undefined
      ? patch.selectedAccountId
      : current.selectedAccountId ?? null,
  }
}

/**
 * 凭据旁边的设置文件。
 *
 * 没有 register 接缝的 harness（0.1.7，以及无头 host）启动时读的就是它，所以它必须扛得住崩溃：
 * 写入走「临时文件 + rename」，写完立刻回读比对再报告成功。
 */
export class GlmCodingPlanModelSettingsStore {
  private readonly filePath: string

  constructor(filePath: string = modelSettingsPath()) {
    this.filePath = filePath
  }

  path(): string {
    return this.filePath
  }

  async read(): Promise<GlmCodingPlanModelSettings> {
    try {
      return parseGlmCodingPlanModelSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
    } catch {
      // 读不到或读坏了就回落出厂默认。
      return defaultGlmCodingPlanSettings()
    }
  }

  async write(settings: GlmCodingPlanModelSettings): Promise<void> {
    const normalized = parseGlmCodingPlanModelSettings(settings)
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    const temporary = this.filePath + '.tmp.' + Date.now()
    await fs.writeFile(temporary, JSON.stringify(normalized, null, 2) + '\n', 'utf8')
    await fs.rename(temporary, this.filePath)
    const restored = parseGlmCodingPlanModelSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
    if (!isDeepStrictEqual(restored, normalized)) {
      throw new Error('GLM 模型设置写入失败：落盘的选择与刚写入的不一致')
    }
  }

  /**
   * 在与凭据写入同一条按路径排队的锁里做「读-改-写」。
   *
   * 没有它，两个同时落地的补丁各读同一份文档，后一个写会把前一个悄悄丢掉——
   * 一次没有任何报错的模型选择丢失。
   */
  updateSettings(patch: GlmCodingPlanSettingsPatch): Promise<GlmCodingPlanModelSettings> {
    return serialize(this.filePath, async () => {
      const next = mergeGlmCodingPlanSettings(await this.read(), patch)
      await this.write(next)
      return next
    })
  }
}

/**
 * 把模型选择绑到 DSH 设置文档（harness 还提供 register 接缝时），
 * 否则绑到凭据旁边的 JSON 文件。
 */
export function registerGlmCodingPlanPreferenceStore(
  settings?: unknown,
  fallbackStore: GlmCodingPlanModelSettingsStore = new GlmCodingPlanModelSettingsStore(),
): GlmCodingPlanPreferenceStore {
  if (!hasRegister(settings)) {
    // 没有设置命名空间可写时，凭据旁边的 JSON 文件就是 store。它在这里被读一次。
    let snapshot: GlmCodingPlanModelSettings = defaultGlmCodingPlanSettings()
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

  const scope = settings.register(resolveSettingsNamespace(GLM_CODING_PLAN_PREFERENCES_NAMESPACE), z.object({
    enabled: z.boolean().default(true),
    enabledModelIds: z.array(z.string()).default([...DEFAULT_ENABLED_MODEL_IDS]),
    contextWindowOverrides: z.dict(z.number()).default({}),
    defaultReasoningEffort: z
      .union([
        ...GLM_REASONING_EFFORTS.map((effort) => z.const(effort)),
        z.const(null),
      ])
      .default(null),
    selectedAccountId: z.union([z.string(), z.const(null)]).default(null),
  })) as SettingsScope<{
    enabled: boolean
    enabledModelIds: string[]
    contextWindowOverrides: Record<string, number>
    defaultReasoningEffort: GlmReasoningEffort | null
    selectedAccountId: string | null
  }>

  const currentValue = (): GlmCodingPlanModelSettings => {
    return parseGlmCodingPlanModelSettings(scope.get())
  }

  return {
    // register 后端是同步读的，没有要等的；这个接缝存在是为了调用方不必知道自己拿的是哪一个。
    ready: async () => undefined,
    status: currentValue,
    update: async (patch) => {
      // 拿第二读去合并、第一读去落盘，正是这个 store 要避免的丢失更新。
      const normalized = mergeGlmCodingPlanSettings(currentValue(), patch)
      await scope.update(normalized)
      // 同时镜像进文件，这样下一次跑在没有 register 接缝的 harness 上时用户的选择还在。
      void fallbackStore.updateSettings(patch).catch(() => undefined)
      return normalized
    },
  }
}

export { listModelIds }
