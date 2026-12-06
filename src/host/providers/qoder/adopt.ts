
/** 只读导入本机客户端登录态；仅在用户显式 opt in 后调用，永不写入。 */

import { readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  QODER_REGIONS,
  type QoderAdoptResultDto,
  type QoderRegion,
} from '../../../shared/qoder-contracts.ts'
import {
  QODER_AUTH_FILE,
  QODER_CONFIG_DIR,
  QODER_MACHINE_ID_FILE,
} from './types.ts'
import { decryptQoderAdoptPayload } from './cosy.ts'
import { fetchQoderUserInfo, type QoderRequestOptions } from './client.ts'
import { qoderExpiresAtFrom, QODER_CLI_CREDENTIAL_SOURCE, type QoderCredentials } from './token-store.ts'

export const QODER_AUTH_PATH_ENV = 'QODER_CLI_AUTH_PATH'

export const QODER_MACHINE_ID_PATH_ENV = 'QODER_CLI_MACHINE_ID_PATH'

/** qodercli 的家目录（HOME / USERPROFILE 再退到 os.homedir()，与兄弟线路同一口径）。 */
export function qoderCliHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = (env.HOME ?? '').trim() || (env.USERPROFILE ?? '').trim()
  return home === '' ? os.homedir() : home
}

/** qodercli 的凭据文件路径。 */
export function qoderCliAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (env[QODER_AUTH_PATH_ENV] ?? '').trim()
  if (explicit !== '') return explicit
  return path.join(qoderCliHomeDir(env), QODER_CONFIG_DIR, '.auth', QODER_AUTH_FILE)
}

export function qoderCliMachineIdFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (env[QODER_MACHINE_ID_PATH_ENV] ?? '').trim()
  if (explicit !== '') return explicit
  return path.join(qoderCliHomeDir(env), QODER_CONFIG_DIR, '.auth', QODER_MACHINE_ID_FILE)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value !== 'string' ? undefined : value.trim() === '' ? undefined : value.trim()
}

export interface QoderAdoptedCredential {
  readonly adopted: true
  readonly source: typeof QODER_CLI_CREDENTIAL_SOURCE
  readonly sourcePath: string
  readonly credentials: QoderCredentials
}

/** adopt 失败原因，直接取自冻结契约的 QoderAdoptResultDto['reason']，不另立一套。 */
export type QoderAdoptReason = NonNullable<QoderAdoptResultDto['reason']>

/**
 * 每个失败原因对应的一句可照做的下一步。
 *
 * 五个取值各自的下一步不同，所以分开写而不是拼一句「导入失败」。
 */
export const ADOPT_REASON_HINTS: Readonly<Record<QoderAdoptReason, string>> = {
  'no-credentials-file':
    '本机没有找到 qodercli 的登录态文件。请先在 Qoder CLI 里登录一次（qoder 然后 /login），或改用浏览器/PAT 登录本线路。',
  'invalid-credentials':
    'qodercli 的登录态文件读不出来（可能是空的、写坏了，或解密失败）。请改用浏览器/PAT 登录本线路。',
  'unsupported-shape':
    '这份登录态读懂了，但字段组合不认识（上游可能改版）。请改用浏览器/PAT 登录本线路。',
  'not-a-qoder-login':
    '这个文件里没有可用的 Qoder 登录态（没有 access_token）。请改用浏览器/PAT 登录本线路。',
  'region-unresolved':
    '登录态解密成功，但全球区与中国站的 userinfo 都不认这把 token（它可能已过期或被撤销）。请重新登录。',
}

/** 解析一份已解密的 UserInfo 的结论：要么带凭据材料，要么带一个 reason。 */
export type QoderAdoptParse =
  | { readonly ok: true; readonly material: QoderAdoptMaterial }
  | { readonly ok: false; readonly reason: QoderAdoptReason }

/**
 * 从 UserInfo 里读出的凭据材料（区域还没定：格式里没有这个字段，由 userinfo 探测决定）。
 */
export interface QoderAdoptMaterial {
  accessToken: string
  refreshToken: string | null
  expiresAt: number
  uid: string | null
  email: string | null
  accountName: string | null
  organizationId: string | null
  organizationTags: string[]
  dataPolicyAgreed: boolean
}

/**
 * 把一份已解密的 UserInfo JSON 解析成凭据材料。
 *
 * 纯函数、导出：格式规则可以脱离文件系统与网络被测试。
 */
export function parseQoderAdoptedUserInfo(value: unknown): QoderAdoptParse {
  if (!isRecord(value)) return { ok: false, reason: 'invalid-credentials' }
  const accessToken = nonEmptyString(value.access_token) ?? nonEmptyString(value.security_oauth_token)
  if (accessToken === undefined) return { ok: false, reason: 'not-a-qoder-login' }
  const tags = Array.isArray(value.organization_tags)
    ? value.organization_tags.filter((tag): tag is string => typeof tag === 'string' && tag !== '')
    : []
  return {
    ok: true,
    material: {
      accessToken,
      refreshToken: nonEmptyString(value.refresh_token) ?? null,
      expiresAt: qoderExpiresAtFrom(value.expire_time ?? value.expires_at, value.expires_in),
      uid: nonEmptyString(value.uid) ?? null,
      email: nonEmptyString(value.email) ?? null,
      accountName: nonEmptyString(value.name) ?? nonEmptyString(value.username) ?? null,
      organizationId: nonEmptyString(value.organization_id) ?? null,
      organizationTags: tags,
      dataPolicyAgreed: value.data_policy_agreed === true,
    },
  }
}

async function existsAsFile(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isFile()
  } catch {
    return false
  }
}

/**
 * 本机有没有可导入的 qodercli 登录态（凭据文件 + machine_id 都在才算）。
 *
 * 启动路径安全：它**从不**打开候选文件去读（同 step-code adopt 的那条规则）。
 */
export async function qoderAdoptPresence(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  return await existsAsFile(qoderCliAuthPath(env)) && await existsAsFile(qoderCliMachineIdFilePath(env))
}

/** 一次 adopt 的结论：给卡片的切片 + （成功时）真正要落盘的凭据。 */
export interface QoderAdoptOutcome {
  readonly result: QoderAdoptResultDto
  readonly adopted?: QoderAdoptedCredential
  readonly sourcePath?: string
}

export interface QoderAdoptOptions {
  /** 环境变量读取处；缺省 process.env，且**调用时**读取。 */
  env?: NodeJS.ProcessEnv
  fetchFn?: typeof fetch
}

/**
 * 只读导入本机 qodercli 登录态。
 *
 * **只在用户显式 opt in 之后调用**。永不抛出、永不拒绝。
 */
export async function adoptQoderSignIn(
  options: QoderAdoptOptions = {},
): Promise<QoderAdoptOutcome> {
  const env = options.env ?? process.env
  const authPath = qoderCliAuthPath(env)
  const machineIdFile = qoderCliMachineIdFilePath(env)

  if (!await existsAsFile(authPath) || !await existsAsFile(machineIdFile)) {
    return {
      result: { attempted: false, adopted: false, reason: 'no-credentials-file' },
      sourcePath: authPath,
    }
  }

  let machineId: string
  let content: string
  try {
    machineId = (await readFile(machineIdFile, 'utf8')).trim()
    content = await readFile(authPath, 'utf8')
    if (machineId === '') throw new Error('empty machine_id')
  } catch {
    return { result: { attempted: true, adopted: false, reason: 'invalid-credentials' }, sourcePath: authPath }
  }

  let plaintext: string
  try {
    plaintext = decryptQoderAdoptPayload(content, machineId)
  } catch {
    return { result: { attempted: true, adopted: false, reason: 'invalid-credentials' }, sourcePath: authPath }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(plaintext) as unknown
  } catch {
    return { result: { attempted: true, adopted: false, reason: 'invalid-credentials' }, sourcePath: authPath }
  }

  const result = parseQoderAdoptedUserInfo(parsed)
  if (!result.ok) {
    return { result: { attempted: true, adopted: false, reason: result.reason }, sourcePath: authPath }
  }
  const material = result.material

  let region: QoderRegion | null = null
  let probedName: string | null = null
  let probedEmail: string | null = null
  for (const candidate of QODER_REGIONS) {
    try {
      const info = await fetchQoderUserInfo(material.accessToken, candidate, {
        ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
        env,
      })
      region = candidate
      probedName = info.name === '' ? null : info.name
      probedEmail = info.email === '' ? null : info.email
      break
    } catch {
    }
  }
  if (region === null) {
    return { result: { attempted: true, adopted: false, reason: 'region-unresolved' }, sourcePath: authPath }
  }

  const credentials: QoderCredentials = {
    accessToken: material.accessToken,
    refreshToken: material.refreshToken,
    expiresAt: material.expiresAt,
    region,
    origin: 'adopt',
    uid: material.uid,
    email: probedEmail ?? material.email,
    accountName: probedName ?? material.accountName,
    personalToken: null,
    organizationId: material.organizationId,
    organizationTags: material.organizationTags,
    dataPolicyAgreed: material.dataPolicyAgreed,
    authenticatedAt: Date.now(),
    adopted: true,
    source: QODER_CLI_CREDENTIAL_SOURCE,
    sourcePath: authPath,
  }
  return {
    result: { attempted: true, adopted: true, region },
    adopted: { adopted: true, source: QODER_CLI_CREDENTIAL_SOURCE, sourcePath: authPath, credentials },
    sourcePath: authPath,
  }
}

/** 只要那张给卡片的切片（不带走凭据）。 */
export async function readQoderAdoptResult(
  options: QoderAdoptOptions = {},
): Promise<QoderAdoptResultDto> {
  return (await adoptQoderSignIn(options)).result
}
