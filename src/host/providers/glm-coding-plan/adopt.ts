
/** 只读导入本机客户端登录态；仅在用户显式 opt in 后调用，永不写入。 */

import { createDecipheriv, createHash } from 'node:crypto'
// 只按名导入 readFile / stat，不要放宽成 fs 命名空间对象或 star-import。
import { readFile, stat } from 'node:fs/promises'
import { homedir, platform, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import type { GlmAdoptResultDto, GlmRegion } from '../../../shared/glm-coding-plan-contracts.ts'
import type { GlmCodingPlanKey } from './exchange.ts'
import {
  GlmCodingPlanUnavailableError,
  exchangeForCodingPlanKey,
} from './exchange.ts'
import { DEFAULT_REGION } from './types.ts'

export const ZCODE_DATA_BASE_DIR_ENV = 'ZCODE_DATA_BASE_DIR'

export const ZCODE_CREDENTIAL_SECRET_ENV = 'ZCODE_CREDENTIAL_SECRET'

const ZCODE_CREDENTIAL_DIR_SEGMENTS = ['.zcode', 'v2'] as const

export const ZCODE_CREDENTIAL_FILE = 'credentials.json'

/**
 * `oauth:{zai|bigmodel}:*` 是**两个部署各自的**令牌，`oauth:active_provider` 说明
 * 哪一区是当前活跃登录态。上游 `clearZaiLoginCredentials` 还透露了一件事：这个键
 * 只在活跃区是 zai 时才存在（它会连同 zai 的三个键一起删掉）。
 */
export const ZCODE_CREDENTIAL_KEYS = {
  activeProvider: 'oauth:active_provider',
  zaiAccessToken: 'oauth:zai:access_token',
  zaiRefreshToken: 'oauth:zai:refresh_token',
  zaiUserInfo: 'oauth:zai:user_info',
  bigmodelAccessToken: 'oauth:bigmodel:access_token',
  bigmodelRefreshToken: 'oauth:bigmodel:refresh_token',
  bigmodelUserInfo: 'oauth:bigmodel:user_info',
  zcodeJwtToken: 'zcodejwttoken',
} as const

const REGION_BY_ACTIVE_PROVIDER: Readonly<Partial<Record<string, GlmRegion>>> = {
  zai: 'intl',
  bigmodel: 'cn',
}

function providerKeys(provider: 'zai' | 'bigmodel'): {
  accessToken: string
  refreshToken: string
  userInfo: string
} {
  const prefix = 'oauth:' + provider + ':'
  return {
    accessToken: prefix + 'access_token',
    refreshToken: prefix + 'refresh_token',
    userInfo: prefix + 'user_info',
  }
}

export function regionForActiveProvider(value: string | undefined): GlmRegion | undefined {
  if (value === undefined) return undefined
  return REGION_BY_ACTIVE_PROVIDER[value.trim().toLowerCase()]
}

export const ENCRYPTED_VALUE_PREFIX = 'enc:v1:'

export const CREDENTIAL_CIPHER_ALGORITHM = 'aes-256-gcm'

export const CREDENTIAL_CIPHER_IV_BYTES = 12

export const CREDENTIAL_CIPHER_AUTH_TAG_BYTES = 16

/** 一份 adopt 成功的凭据来自哪里，供卡片与号池记录。 */
export const ZCODE_CREDENTIAL_SOURCE = 'zcode-client'

/** adopt 失败原因，直接取自冻结契约的 `GlmAdoptResultDto['reason']`，不另立一套。 */
export type GlmAdoptReason = NonNullable<GlmAdoptResultDto['reason']>

/**
 * 六个取值里 `secret-unavailable` 在本实现中**不会产生**，但契约已冻结了它，
 * 这里仍给它一句文案：判据见 `zcodeCredentialFallbackSecret` 的注释——
 * 密钥永远能从 platform + homedir + username 推出来，所以「拿不到密钥」
 */
export const ADOPT_REASON_HINTS: Readonly<Record<GlmAdoptReason, string>> = {
  'no-credentials-file': '本机没有找到 ZCode 的凭据文件。请先在 ZCode 客户端登录一次，或改用浏览器登录本线路。',
  'secret-unavailable': '无法确定凭据文件的解密密钥（当前实现不会出现，预留给将来要求显式密钥的变体）。请改用浏览器登录。',
  'decrypt-failed': '凭据文件用的密钥本插件算不出来（多半是 ZCODE_CREDENTIAL_SECRET 与本进程不一致）。请改用浏览器登录。',
  'token-expired': 'ZCode 客户端里的这份登录态已经过期。请在 ZCode 客户端重新登录后再试一次，或改用浏览器登录。',
  'exchange-failed': '用这份登录态换取 Coding Plan Key 失败。请改用浏览器登录，以便看到完整原因。',
  'not-a-zcode-login': '凭据文件里没有可用的 ZCode 登录态。请在 ZCode 客户端登录一次，或改用浏览器登录。',
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * 展开用户路径：`~` 与 `~/x` 走 home，其余按绝对路径解析。
 */
function resolveUserPath(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return join(homedir(), value.slice(2))
  return resolve(value)
}

/**
 * ZCode 的数据根目录。
 *
 * 变量优先级与客户端一致：非空的 `ZCODE_DATA_BASE_DIR` 说了算，空白值按未设置处理
 * （否则在 Windows 上会解析成一个盘符相对路径），否则是 `os.homedir()`。
 */
export function zcodeDataBaseDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = (env[ZCODE_DATA_BASE_DIR_ENV] ?? '').trim()
  return resolveUserPath(override === '' ? homedir() : override)
}

/** 本模块会看的那一个凭据文件路径。 */
export function zcodeCredentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(zcodeDataBaseDir(env), ...ZCODE_CREDENTIAL_DIR_SEGMENTS, ZCODE_CREDENTIAL_FILE)
}

/**
 * 候选路径，优先级最高的一个在前。
 *
 * 刻意**只有一条**候选，这是个明说的判断：这里的环境变量正是**客户端自己的**判定口径
 * （客户端也是 `baseDir ?? env ?? homedir()`），多查一个常规路径等于去猜一个客户端
 * 当前并未使用的配置，把另一个配置的凭据当成现在的登录态（照 `codex-adopt.ts` 同一条理由）。
 */
export function zcodeCredentialPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  return [zcodeCredentialsPath(env)]
}

interface ExistingFile {
  path: string
  modifiedAt: number | null
}

/**
 * 找出第一个存在的**普通文件**，只 stat。
 *
 * 用 stat 而不是 lstat：经由符号链接到达的凭据文件是一种合法布局（用户可能把配置放在
 * 链接后面），这里问的是「客户端在那里有没有一个文件」，不是「怎么到达的」。
 */
async function firstExistingFile(paths: readonly string[]): Promise<ExistingFile | null> {
  for (const candidate of paths) {
    try {
      const info = await stat(candidate)
      if (info.isFile()) return { path: candidate, modifiedAt: info.mtimeMs }
    } catch {
    }
  }
  return null
}

export interface ZcodeCredentialPresence {
  /** 有没有候选存在。它**不**对「能不能用」发表任何意见。 */
  present: boolean
  path: string | null
  /**
   * 查过的每一个候选，按优先级，无论存不存在。
   *
   * 一起返回是为了让卡片打印它确切地看过哪些地方：只告诉用户第一个路径，
   * 「没装 ZCode」与「你的 ZCode 存在别处」这两件事看起来完全一样。
   */
  searched: string[]
}

/**
 * 本机有没有一份 ZCode 登录态可以提供。
 *
 * 可以在插件启动时安全调用：它**从不**以读方式打开任何候选，所以没 opt in 的用户，
 * 他的令牌内容根本不会被读到。只有 stat 跑起来，它泄露的只是存在性与时间戳。
 */
export async function zcodeCredentialPresence(
  paths: readonly string[] = zcodeCredentialPaths(),
): Promise<ZcodeCredentialPresence> {
  const searched = [...paths]
  const found = await firstExistingFile(searched)
  return found === null
    ? { present: false, path: null, searched }
    : { present: true, path: found.path, searched }
}

export function zcodeCredentialFallbackSecret(): string {
  let username = 'unknown'
  try {
    username = userInfo().username
  } catch {
  }
  return 'zcode-credential-fallback:' + platform() + ':' + homedir() + ':' + username
}

/**
 * `ZCODE_CREDENTIAL_SECRET` 去空白后非空才作数，否则用 `zcodeCredentialFallbackSecret()`。
 */
export function deriveZcodeCredentialKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const configured = (env[ZCODE_CREDENTIAL_SECRET_ENV] ?? '').trim()
  const secret = configured === '' ? zcodeCredentialFallbackSecret() : configured
  return createHash('sha256').update(secret).digest()
}

/**
 * 解一个凭据值，**永不抛错**：解不开就是 undefined。
 */
export function decryptZcodeCredentialValue(value: string, key: Buffer): string | undefined {
  if (!value.startsWith(ENCRYPTED_VALUE_PREFIX)) return value
  const parts = value.slice(ENCRYPTED_VALUE_PREFIX.length).split('.')
  if (parts.length !== 3) return undefined
  const [ivRaw, tagRaw, cipherRaw] = parts
  if (!ivRaw || !tagRaw || !cipherRaw) return undefined

  try {
    const iv = Buffer.from(ivRaw, 'base64url')
    const authTag = Buffer.from(tagRaw, 'base64url')
    const cipherText = Buffer.from(cipherRaw, 'base64url')
    if (iv.length !== CREDENTIAL_CIPHER_IV_BYTES) return undefined
    if (authTag.length !== CREDENTIAL_CIPHER_AUTH_TAG_BYTES) return undefined
    const decipher = createDecipheriv(CREDENTIAL_CIPHER_ALGORITHM, key, iv)
    decipher.setAuthTag(authTag)
    return Buffer.concat([decipher.update(cipherText), decipher.final()]).toString('utf8')
  } catch {
    // 密钥不匹配、密文被截断、认证标签对不上：上游把它们都归成一句
    // 「key mismatch or corrupted ciphertext」，这里同样只给一个「解不开」。
    return undefined
  }
}

/**
 * 只解码不校验地读一个 JWT 的 claims。
 *
 * 第二段是 payload；签名不碰，结果只用于下面那个 `exp`。
 * **不做任何校验，也不可能在这里校验**——签名密钥是签发方的，本插件没有也不该持有。
 * 所以它拒绝的是「凭空发明」：解不开就当这份令牌什么都没说。
 */
function decodeJwtClaims(token: string): Record<string, unknown> | undefined {
  const parts = token.split('.')
  if (parts.length !== 3) return undefined
  try {
    const value = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as unknown
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * 这枚 access_token 自己说过它过期了吗？
 *
 * RFC 7519 的 `exp` 以**秒**计，所以这里换算成毫秒再与 `now` 比——一千倍的单位差在
 * 方向错的时候是静默的，而本模块的方向正是「宁可早判过期」。
 * 只认有限且为正的数字；字符串、null、NaN、缺字段一律当「这份令牌没说过」= 没过期。
 */
export function zcodeAccessTokenExpired(accessToken: string, now: number = Date.now()): boolean {
  const claims = decodeJwtClaims(accessToken)
  if (claims === undefined) return false
  const exp = claims['exp']
  if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= 0) return false
  return exp * 1000 <= now
}

export interface ZcodeLocalSignIn {
  readonly sourcePath: string
  readonly region: GlmRegion
  readonly accessToken: string
  readonly refreshToken: string | null
  readonly zcodeJwtToken: string | null
  readonly userId: string | null
  readonly email: string | null
  readonly displayName: string | null
    /**
   * 上游给了头像时只记「有」。
   *
   * 刻意**不取**原始字节：冻结契约 `GlmAccountDto` 的注释写明了这一点
   * （「本插件不落 `user.avatar` 的原始字节，只保留是否已取到」）。
   */
  readonly hasAvatar: boolean
  /** 凭据文件最后被写入的时刻（Unix 毫秒）。它是 mtime，**不是**登录时刻，仅供诊断。 */
  readonly sourceModifiedAt: number | null
  readonly readAt: number
}

/** 读取失败的三种形状，对应 `GlmAdoptResultDto` 里同样三个 reason。 */
export type ZcodeLocalReadFailure = 'no-credentials-file' | 'not-a-zcode-login' | 'decrypt-failed'

export type ZcodeLocalRead =
  | { readonly ok: true; readonly signIn: ZcodeLocalSignIn }
  | { readonly ok: false; readonly reason: ZcodeLocalReadFailure; readonly sourcePath: string | null }

/** 从键上读一个值的三种结局。区分「没有」与「有但解不开」，否则两种失败会混成一个 reason。 */
type Slot =
  | { readonly kind: 'absent' }
  | { readonly kind: 'plain'; readonly value: string }
  | { readonly kind: 'locked' }

/**
 * 读本机 ZCode 的登录态；第一个能用的候选获胜。
 *
 * **只在用户显式 opt in 之后调用**。
 */
export async function readZcodeLocalSignIn(
  paths: readonly string[] = zcodeCredentialPaths(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<ZcodeLocalRead> {
  const found = await firstExistingFile(paths)
  if (found === null) return { ok: false, reason: 'no-credentials-file', sourcePath: null }

  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(found.path, 'utf8')) as unknown
  } catch {
    // 可枚举且对调用方都无害：ENOENT / EACCES / EISDIR，以及被写到一半的文件上的 SyntaxError。
    return { ok: false, reason: 'not-a-zcode-login', sourcePath: found.path }
  }
  if (!isRecord(parsed)) return { ok: false, reason: 'not-a-zcode-login', sourcePath: found.path }

  // 上游的 parseCredentialRecord 遇到非字符串的值是**抛错**（"Credential record value
  const raw: Record<string, string> = {}
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === 'string') raw[key] = value
  }

  const key = deriveZcodeCredentialKey(env)
  const slot = (name: string): Slot => {
    const value = raw[name]
    if (value === undefined) return { kind: 'absent' }
    if (!value.startsWith(ENCRYPTED_VALUE_PREFIX)) return { kind: 'plain', value }
    const decrypted = decryptZcodeCredentialValue(value, key)
    return decrypted === undefined ? { kind: 'locked' } : { kind: 'plain', value: decrypted }
  }
  /** 可选字段：解不开或没有都只是「没有」，绝不让整次 adopt 失败。 */
  const optional = (name: string): string | null => {
    const foundSlot = slot(name)
    return foundSlot.kind === 'plain' ? nonEmptyString(foundSlot.value) ?? null : null
  }

  const activeSlot = slot(ZCODE_CREDENTIAL_KEYS.activeProvider)
  if (activeSlot.kind === 'locked') return { ok: false, reason: 'decrypt-failed', sourcePath: found.path }
  const marker = activeSlot.kind === 'plain' ? activeSlot.value : undefined

  const zaiKeys = providerKeys('zai')
  const bigmodelKeys = providerKeys('bigmodel')
  const region = resolveRegion(marker, (name: string): boolean => (raw[name] ?? '') !== '')
  if (region === undefined) return { ok: false, reason: 'not-a-zcode-login', sourcePath: found.path }
  const keys = region === 'intl' ? zaiKeys : bigmodelKeys

  const accessSlot = slot(keys.accessToken)
  if (accessSlot.kind === 'locked') return { ok: false, reason: 'decrypt-failed', sourcePath: found.path }
  const accessToken = accessSlot.kind === 'plain' ? nonEmptyString(accessSlot.value) : undefined
  // 两个区的 access_token 都没有：这份文件不是一份可用的 ZCode 登录态。
  if (accessToken === undefined) return { ok: false, reason: 'not-a-zcode-login', sourcePath: found.path }

  const user = readUserInfo(optional(keys.userInfo))
  return {
    ok: true,
    signIn: {
      sourcePath: found.path,
      region,
      accessToken,
      refreshToken: optional(keys.refreshToken),
      zcodeJwtToken: optional(ZCODE_CREDENTIAL_KEYS.zcodeJwtToken),
      userId: user.userId,
      email: user.email,
      displayName: user.displayName,
      hasAvatar: user.hasAvatar,
      sourceModifiedAt: found.modifiedAt,
      readAt: Date.now(),
    },
  }
}

/**
 * 这次 adopt 用的是哪个区。
 */
function resolveRegion(
  marker: string | undefined,
  hasValue: (key: string) => boolean,
): GlmRegion | undefined {
  const declared = regionForActiveProvider(marker)
  if (declared !== undefined) return declared
  const zaiKeys = providerKeys('zai')
  const bigmodelKeys = providerKeys('bigmodel')
  const hasZai = hasValue(zaiKeys.accessToken)
  const hasBigmodel = hasValue(bigmodelKeys.accessToken)
  if (hasZai && !hasBigmodel) return 'intl'
  if (hasBigmodel && !hasZai) return 'cn'
  if (hasZai && hasBigmodel) return DEFAULT_REGION
  return undefined
}

/**
 * `oauth:{区}:user_info` 解出来的那一小块身份信息。
 *
 * 上游 `saveZaiLoginCredentials` 写进去的是 `JSON.stringify(payload.user)`，
 * 即一段 JSON 文本，形状是 `ZaiLoginCredentialUser`：`{user_id?, email?, name?, avatar?}`。
 * 解不开或不是对象时全部降级为 null —— 身份信息是装饰，缺了它不该毁掉一次可用的登录态。
 */
function readUserInfo(raw: string | null): {
  userId: string | null
  email: string | null
  displayName: string | null
  hasAvatar: boolean
} {
  if (raw === null) return { userId: null, email: null, displayName: null, hasAvatar: false }
  try {
    const value = JSON.parse(raw) as unknown
    if (!isRecord(value)) return { userId: null, email: null, displayName: null, hasAvatar: false }
    return {
      userId: nonEmptyString(value['user_id']) ?? null,
      email: nonEmptyString(value['email']) ?? null,
      displayName: nonEmptyString(value['name']) ?? null,
      hasAvatar: nonEmptyString(value['avatar']) !== undefined,
    }
  } catch {
    return { userId: null, email: null, displayName: null, hasAvatar: false }
  }
}

export interface GlmAdoptedCredential {
  /**
   * 号池标记，每一次快照上都是字面量 `true`。
   *
   * 是一个**判别式**而不是一句描述：存了这个记录的号池必须拒绝刷新它，
   * 而一个能拿来判断的布尔比一句能被读过去的注释更难被忽略。
   */
  readonly adopted: true
  readonly source: typeof ZCODE_CREDENTIAL_SOURCE
  readonly sourcePath: string
  readonly region: GlmRegion
  readonly accessToken: string
  /** 见 `ZcodeLocalSignIn.refreshToken`：没有刷新接口，不要据此实现刷新。 */
  readonly refreshToken: string | null
  readonly zcodeJwtToken: string | null
  readonly userId: string | null
  readonly email: string | null
  readonly displayName: string | null
  readonly hasAvatar: boolean
  /**
   * 本插件接管这份登录态的时刻（Unix 毫秒）。
   *
   * 它**不是**上游的登录时刻——那份文件里没有这个信息，凭据文件的 mtime 也只是
   * 「最后一次写盘」而不是「最后一次登录」。宁可给一个诚实的口径，
   * 也不要让一个看起来更精确、其实是猜的数被卡片显示出来。
   */
  readonly authenticatedAt: number
  /**
   * 里面已经包含验活结果：拿不到 Coding Plan 套餐的账号在这一步就报错，
   * 而不是带着一把「能创建但不能用」的 Key 进对话。
   */
  readonly codingPlan: GlmCodingPlanKey
}

export interface GlmAdoptOutcome {
  readonly result: GlmAdoptResultDto
  readonly adopted: GlmAdoptedCredential | null
}

export interface GlmAdoptOptions {
  paths?: readonly string[]
  env?: NodeJS.ProcessEnv
  /** 注入的 fetch；测试全部走它，所以本文件离网。 */
  fetchFn?: typeof fetch
  signal?: AbortSignal
  timeoutMs?: number
}

/**
 * 把兑换链的一次失败归到契约的两个 reason 之一。
 *
 * - 链路通、但这把 Key 不能服务 Coding Plan（`GlmCodingPlanUnavailableError`）→
 *   `exchange-failed`：处置是「这个账号没有套餐」，说成 token 过期会把用户引到错误的操作上。
 */
function classifyExchangeFailure(error: unknown): 'token-expired' | 'exchange-failed' {
  if (error instanceof GlmCodingPlanUnavailableError) return 'exchange-failed'
  const message = error instanceof Error ? error.message : String(error)
  const status = /HTTP\s+(\d{3})/.exec(message)?.[1]
  return status === '401' || status === '403' ? 'token-expired' : 'exchange-failed'
}

/**
 * adopt：读本机 ZCode 的登录态，解出 access_token，走**与浏览器登录完全相同**的那一套兑换。
 */
export async function adoptZcodeSignIn(options: GlmAdoptOptions = {}): Promise<GlmAdoptOutcome> {
  const env = options.env ?? process.env
  const paths = options.paths ?? zcodeCredentialPaths(env)
  const read = await readZcodeLocalSignIn(paths, env)

  if (!read.ok) {
    return {
      result: {
        attempted: read.reason !== 'no-credentials-file',
        adopted: false,
        reason: read.reason,
      },
      adopted: null,
    }
  }
  const signIn = read.signIn

  // 本地就能判定的过期先判掉：省掉一整条兑换链，也省掉一次对上游的打扰。
  if (zcodeAccessTokenExpired(signIn.accessToken)) {
    return {
      result: { attempted: true, adopted: false, reason: 'token-expired', region: signIn.region },
      adopted: null,
    }
  }

  let codingPlan: GlmCodingPlanKey
  try {
    codingPlan = await exchangeForCodingPlanKey(signIn.accessToken, signIn.region, {
      ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      env,
    })
  } catch (error) {
    if (options.signal?.aborted === true) throw error
    return {
      result: {
        attempted: true,
        adopted: false,
        reason: classifyExchangeFailure(error),
        region: signIn.region,
      },
      adopted: null,
    }
  }

  return {
    result: { attempted: true, adopted: true, region: signIn.region },
    adopted: {
      adopted: true,
      source: ZCODE_CREDENTIAL_SOURCE,
      sourcePath: signIn.sourcePath,
      region: signIn.region,
      accessToken: signIn.accessToken,
      refreshToken: signIn.refreshToken,
      zcodeJwtToken: signIn.zcodeJwtToken,
      userId: signIn.userId,
      email: signIn.email,
      displayName: signIn.displayName,
      hasAvatar: signIn.hasAvatar,
      authenticatedAt: signIn.readAt,
      codingPlan,
    },
  }
}

/**
 * 一份值是不是本模块产出的 adopt 快照。
 */
export function isAdoptedZcodeCredential(value: unknown): value is GlmAdoptedCredential {
  if (!isRecord(value)) return false
  return value.adopted === true
    && value.source === ZCODE_CREDENTIAL_SOURCE
    && isRecord(value.codingPlan)
}
