
/** 只读导入本机客户端登录态；仅在用户显式 opt in 后调用，永不写入。 */

import { readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  isStepCodeProfile,
  stepCodeRegionOf,
  type StepCodeAdoptResultDto,
  type StepCodeProfile,
} from '../../../shared/step-code-contracts.ts'
import {
  STEPCODE_ADOPT_PATHS,
  STEPCODE_AUTH_FILE,
  STEPCODE_CONFIG_DIR,
  normalizeProfile,
} from './types.ts'
import {
  STATIC_EXPIRES_AT,
  STATIC_REFRESH_TOKEN,
  UID_MAX_LENGTH,
  UID_PATTERN,
} from './types.ts'
import { stepCodeCredentialFromLogin, type StepCodeStoredCredential } from './oauth.ts'

export const LEGACY_RENAMED_CONFIG_DIR = '.step-harness'

/**
 * 有了它，本模块（以及测试）不必碰开发者的真实 profile 就能被驱动；
 * 它也是官方自己给「嵌入式宿主」留的口子。
 */
export const STEPCODE_AUTH_PATH_ENV = 'STEPCODE_AUTH_PATH'

export const STEPCODE_LEGACY_AUTH_PATH_ENV = 'STEPCODE_LEGACY_AUTH_PATH'

export const STEPCODE_CONFIG_DIR_ENV = 'STEPCODE_CONFIG_DIR'

export const STEP_CODING_AGENT_DIR_ENV = 'STEP_CODING_AGENT_DIR'

/**
 * 读的是 HOME / USERPROFILE 再退到 os.homedir()——与官方同一口径，所以 Windows 上
 * 拿到的是 %USERPROFILE%、POSIX 上是 ~。
 */
export function stepCodeHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = (env.HOME ?? '').trim() || (env.USERPROFILE ?? '').trim()
  return home === '' ? os.homedir() : home
}

export function stepCodeConfigRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = (env[STEP_CODING_AGENT_DIR_ENV] ?? '').trim()
  if (override !== '') {
    const agentDir = path.resolve(override)
    const parent = path.dirname(agentDir)
    // 文件系统根没有兄弟目录可放凭据；此时留在 agent 目录内，而不是写到命名空间之外。
    return parent === agentDir ? agentDir : parent
  }
  const configDir = (env[STEPCODE_CONFIG_DIR_ENV] ?? '').trim() || STEPCODE_CONFIG_DIR
  return path.join(stepCodeHomeDir(env), configDir)
}

/**
 * adopt 会读的每一个路径，按优先级排列。
 */
export function stepCodeAdoptPaths(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const explicitLegacy = (env[STEPCODE_LEGACY_AUTH_PATH_ENV] ?? '').trim()
  if (explicitLegacy !== '') return [explicitLegacy]
  const explicit = (env[STEPCODE_AUTH_PATH_ENV] ?? '').trim()
  const root = stepCodeConfigRoot(env)
  const canonical = STEPCODE_ADOPT_PATHS.map((relative) => path.join(root, relative))
  if (explicit !== '') return [explicit, ...canonical]
  const retiredRoot = path.join(stepCodeHomeDir(env), LEGACY_RENAMED_CONFIG_DIR)
  return [
    ...canonical,
    path.join(retiredRoot, 'agent', STEPCODE_AUTH_FILE),
    path.join(retiredRoot, STEPCODE_AUTH_FILE),
  ]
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
 * 它是一个**看起来像凭据**的字符串：不排除它，`{ "apiKey": "<your_api_key>" }`
 * 会被当成一次成功的 adopt，然后把一个 401 发到上游。
 */
export const STEPCODE_PLACEHOLDER_KEY = '<your_api_key>'

function readBoundedUid(value: unknown): string | undefined {
  const text = nonEmptyString(value)
  if (text === undefined) return undefined
  return text.length > UID_MAX_LENGTH || !UID_PATTERN.test(text) ? undefined : text
}

export interface StepCodeAdoptedCredential {
  /**
   * 池里的判别式，恒为 true。
   *
   * 一个可被测试的布尔，好过一句需要人去读的注释：adopt 快照永不可刷新、且它的删除
   * 语义与本插件自己登出来的账号不同（后者只删本插件自己的文件）。
   */
  readonly adopted: true
  readonly source: typeof STEPCODE_ADOPT_SOURCE
  readonly sourcePath: string
  readonly credentials: StepCodeStoredCredential
}

export const STEPCODE_ADOPT_SOURCE = 'stepcode-client'

/** adopt 失败原因，直接取自冻结契约的 StepCodeAdoptResultDto['reason']，不另立一套。 */
export type StepCodeAdoptReason = NonNullable<StepCodeAdoptResultDto['reason']>

/**
 * 每个失败原因对应的一句可照做的下一步（给路由层与设置卡片用）。
 *
 * 四个取值各自的下一步不同，所以分开写而不是拼一句「导入失败」：
 * 前两个是「本机没有 / 读不懂」，第三个是「这份登录态没有说自己是哪一区」，
 * 第四个是「这个文件里根本没有 Step 的条目」。
 */
export const ADOPT_REASON_HINTS: Readonly<Record<StepCodeAdoptReason, string>> = {
  'no-credentials-file':
    '本机没有找到 stepcode 的登录态文件。请先在 stepcode 客户端登录一次，或改用浏览器登录本线路。',
  'invalid-credentials':
    'stepcode 的登录态文件读不出来（可能是空的、写坏了，或还是模板里的占位符）。请改用浏览器登录本线路。',
  'unsupported-shape':
    '这份登录态没有写明它属于国区还是国际区，而 Step 的两个区互不通用。'
    + '请改用浏览器登录本线路，并在登录时选择区域。',
  'not-a-stepcode-login':
    '这个文件里没有 stepcode 的登录态（可能是同一份 auth.json 里别的工具的条目）。'
    + '请改用浏览器登录本线路。',
}

/** 解析一份已读入的 JSON 的结论：要么带凭据，要么带一个 reason。 */
export type StepCodeAdoptParse =
  | { readonly ok: true; readonly adopted: StepCodeAdoptedCredential }
  | { readonly ok: false; readonly reason: StepCodeAdoptReason }

const PI_CREDENTIAL_KEY = 'step'

/**
 * 认出一个 api_key：非空、且不是模板占位符。
 */
function readApiKey(value: unknown): string | undefined {
  const text = nonEmptyString(value)
  if (text === undefined || text === STEPCODE_PLACEHOLDER_KEY) return undefined
  return text
}

/**
 * 把一份已读入的登录态文档解析成本线路的 adopt 结果。
 * 纯函数、导出：两代形状的规则可以脱离文件系统被测试（测试用夹具驱动它）。
 */
export function parseAdoptedStepCodeCredential(value: unknown, sourcePath: string): StepCodeAdoptParse {
  if (!isRecord(value)) return { ok: false, reason: 'invalid-credentials' }

  const legacyKey = readApiKey(value.apiKey)
  if (legacyKey !== undefined) {
    const profile = normalizeProfile(value.profile)
    if (profile === undefined) return { ok: false, reason: 'unsupported-shape' }
    const uid = readBoundedUid(value.uid)
    return {
      ok: true,
      adopted: {
        adopted: true,
        source: STEPCODE_ADOPT_SOURCE,
        sourcePath,
        credentials: stepCodeCredentialFromLogin(profile, { apiKey: legacyKey, ...(uid === undefined ? {} : { uid }) }),
      },
    }
  }

  const stored = value[PI_CREDENTIAL_KEY]
  if (isRecord(stored)) {
    const apiKey = readApiKey(stored.access) ?? readApiKey(stored.key)
    if (apiKey === undefined) return { ok: false, reason: 'invalid-credentials' }
    const profile = normalizeProfile(stored.profile)
    if (profile === undefined) return { ok: false, reason: 'unsupported-shape' }
    const uid = readBoundedUid(stored.uid)
    return {
      ok: true,
      adopted: {
        adopted: true,
        source: STEPCODE_ADOPT_SOURCE,
        sourcePath,
        credentials: stepCodeCredentialFromLogin(profile, { apiKey, ...(uid === undefined ? {} : { uid }) }),
      },
    }
  }

  // 一份 pi auth.json 可以装着好几个 provider 的条目；里面有别的条目而没有 step。
  const hasOtherProvider = Object.values(value).some((entry) => isRecord(entry))
  return { ok: false, reason: hasOtherProvider ? 'not-a-stepcode-login' : 'invalid-credentials' }
}

async function existsAsFile(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isFile()
  } catch {
    return false
  }
}

/**
 * 本机有没有可导入的 stepcode 登录态文件。
 *
 * 启动路径安全：它**从不**打开候选文件去读，所以没 opt in 的用户，令牌内容根本没被碰过——
 * 既不被它读，也不被渲染卡片的路由读。只 stat，透露的是存在与时间戳，没有别的。
 */
export async function stepCodeAdoptPresence(
  paths: readonly string[] = stepCodeAdoptPaths(),
): Promise<boolean> {
  for (const candidate of paths) {
    if (await existsAsFile(candidate)) return true
  }
  return false
}

/**
 * 一次 adopt 的结论：给卡片的切片 + （成功时）真正要落盘的凭据。
 *
 * 两者**刻意分开**：凭据只在这里，绝不进 StepCodeAdoptResultDto（那个类型要下发到客户端，
 * 契约里的一切都是公开信息）。
 */
export interface StepCodeAdoptOutcome {
  readonly result: StepCodeAdoptResultDto
  readonly adopted?: StepCodeAdoptedCredential
  readonly sourcePath?: string
}

function absence(paths: readonly string[]): StepCodeAdoptOutcome {
  return {
    result: { attempted: false, adopted: false, reason: 'no-credentials-file' },
    ...(paths[0] === undefined ? {} : { sourcePath: paths[0] }),
  }
}

export interface StepCodeAdoptOptions {
  paths?: readonly string[]
  /** 环境变量读取处；缺省 process.env，且**调用时**读取。 */
  env?: NodeJS.ProcessEnv
}

/**
 * 只读导入本机 stepcode 登录态；第一个可用候选获胜。
 *
 * **只在用户显式 opt in 之后调用**。
 */
export async function adoptStepCodeSignIn(
  options: StepCodeAdoptOptions = {},
): Promise<StepCodeAdoptOutcome> {
  const paths = options.paths ?? stepCodeAdoptPaths(options.env ?? process.env)
  let sawFile = false
  let firstFailure: StepCodeAdoptReason = 'invalid-credentials'
  let firstFailurePath: string | undefined

  for (const candidate of paths) {
    if (!await existsAsFile(candidate)) continue
    sawFile = true
    let parsed: unknown
    try {
      parsed = JSON.parse(await readFile(candidate, 'utf8')) as unknown
    } catch {
      // ENOENT / EACCES / EISDIR / 半写文件的 SyntaxError：对调用方全是良性的。
      if (firstFailurePath === undefined) {
        firstFailure = 'invalid-credentials'
        firstFailurePath = candidate
      }
      continue
    }
    const result = parseAdoptedStepCodeCredential(parsed, candidate)
    if (result.ok) {
      return {
        result: {
          attempted: true,
          adopted: true,
          profile: result.adopted.credentials.profile,
          region: stepCodeRegionOf(result.adopted.credentials.profile),
        },
        adopted: result.adopted,
        sourcePath: candidate,
      }
    }
    if (firstFailurePath === undefined) {
      firstFailure = result.reason
      firstFailurePath = candidate
    }
  }

  if (!sawFile) return absence(paths)
  return {
    result: { attempted: true, adopted: false, reason: firstFailure },
    ...(firstFailurePath === undefined ? {} : { sourcePath: firstFailurePath }),
  }
}

/**
 * 只要那张给卡片的切片（不带走凭据）。
 *
 * 渲染「本机有没有可导入的东西」时用这个：它仍要读文件（所以仍要显式 opt in），
 * 但把凭据留在本模块的返回值之外。
 */
export async function readStepCodeAdoptResult(
  options: StepCodeAdoptOptions = {},
): Promise<StepCodeAdoptResultDto> {
  return (await adoptStepCodeSignIn(options)).result
}