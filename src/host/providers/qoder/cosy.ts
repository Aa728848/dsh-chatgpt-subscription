

import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, publicEncrypt, constants } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { setImmediate as yieldToIO } from 'node:timers/promises'
import { writeFile, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  COSY_CLIENT_TYPE,
  COSY_LOGIN_VERSION,
  COSY_SCENE,
  QODER_BODY_ALPHABET,
  QODER_BODY_PADDING_CHAR,
  QODER_CONFIG_DIR,
  QODER_MACHINE_ID_FILE,
  QODER_STD_ALPHABET,
} from './types.ts'
import { machineIdPath } from './token-store.ts'
import { qoderActiveClientType } from './client-type.ts'

/**
 * runtime RSA-1024 SPKI 公钥（**非秘密公钥**）。
 */
export const QODER_RUNTIME_RSA_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDA8iMH5c02LilrsERw9t6Pv5Nc
4k6Pz1EaDicBMpdpxKduSZu5OANqUq8er4GM95omAGIOPOh+Nx0spthYA2BqGz+l
6HRkPJ7S236FZz73In/KVuLnwI8JJ2CbuJap8kvheCCZpmAWpb/cPx/3Vr/J6I17
XcW+ML9FoCI6AOvOzwIDAQAB
-----END PUBLIC KEY-----`

export function qoderMaskedBytes(entropy: Buffer): Buffer {
  if (entropy.length !== 16) throw new Error('Qoder COSY 熵必须是 16 字节')
  const u = Buffer.from(entropy).reverse()
  u[6] = (u[6]! & 0x0f) | 0x40
  u[8] = (u[8]! & 0x3f) | 0x80
  return u
}

/**
 * 熵 → COSY request UUID。
 */
export function qoderRequestUuid(entropy: Buffer): string {
  const hex = qoderMaskedBytes(entropy).toString('hex')
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16)
    + '-' + hex.slice(16, 20) + '-' + hex.slice(20, 32)
}

function defaultEntropy(): Buffer {
  return randomBytes(16)
}

/**
 * 一次请求的 runtime 凭据材料。
 */
export function generateQoderRuntimeAuthFields(
  rawUserInfo: string,
  entropy: () => Buffer = defaultEntropy,
): { encryptUserInfo: string; key: string } {
  const keyText = qoderMaskedBytes(entropy()).toString('hex').slice(0, 16)
  const keyBytes = Buffer.from(keyText, 'utf8')
  const cipher = createCipheriv('aes-128-cbc', keyBytes, keyBytes)
  const encryptUserInfo = Buffer.concat([cipher.update(rawUserInfo, 'utf8'), cipher.final()]).toString('base64')
  const key = publicEncrypt(
    { key: QODER_RUNTIME_RSA_PUBLIC_KEY, padding: constants.RSA_PKCS1_PADDING },
    keyBytes,
  ).toString('base64')
  return { encryptUserInfo, key }
}

/**
 * 解密一份 qodercli 的凭据文件内容。
 */
export function decryptQoderAdoptPayload(content: string, machineId: string): string {
  const trimmed = content.trim()
  if (trimmed.startsWith('{')) return trimmed
  const keyText = machineId.slice(0, 16)
  if (keyText.length !== 16) throw new Error('machine_id 不足 16 字符，无法解密 qodercli 凭据')
  const keyBytes = Buffer.from(keyText, 'utf8')
  const decipher = createDecipheriv('aes-128-cbc', keyBytes, keyBytes)
  decipher.setAutoPadding(true)
  return Buffer.concat([decipher.update(Buffer.from(trimmed, 'base64')), decipher.final()]).toString('utf8')
}

const ENCODE_TABLE = (() => {
  const table = new Uint8Array(128)
  for (let i = 0; i < QODER_STD_ALPHABET.length; i++) {
    table[QODER_STD_ALPHABET.charCodeAt(i)] = QODER_BODY_ALPHABET.charCodeAt(i)
  }
  table['='.charCodeAt(0)] = QODER_BODY_PADDING_CHAR.charCodeAt(0)
  return table
})()
const ENCODE_SLICE_BYTES = 128 * 1024

/**
 * 请求体编码：raw bytes → standard padded Base64 → alphabet 逐位置映射（`=`→`$`）
 * → 外三段交换（`k=floor(len/3)`，输出 `s[len-k:] + s[k:len-k] + s[:k]`）。
 */
function* encodeBodySlices(raw: string | Buffer): Generator<void, string> {
  const std = Buffer.isBuffer(raw) ? raw.toString('base64') : Buffer.from(raw, 'utf8').toString('base64')
  const n = std.length
  const third = Math.floor(n / 3)
  const out = Buffer.allocUnsafe(n)
  let written = 0
  for (const [from, to] of [[n - third, n], [third, n - third], [0, third]] as const) {
    for (let i = from; i < to;) {
      const end = Math.min(to, i + ENCODE_SLICE_BYTES)
      while (i < end) out[written++] = ENCODE_TABLE[std.charCodeAt(i++)]!
      if (n > ENCODE_SLICE_BYTES && written < n) yield
    }
  }
  return out.toString('latin1')
}

export function encodeQoderBody(raw: string | Buffer): string {
  const slices = encodeBodySlices(raw)
  let part = slices.next()
  while (!part.done) part = slices.next()
  return part.value
}

export async function encodeQoderGenerationBody(raw: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const slices = encodeBodySlices(raw)
  let part = slices.next()
  while (!part.done) {
    await yieldToIO(undefined, { signal })
    part = slices.next()
  }
  return part.value
}

export interface QoderCosyIdentity {
  uid: string
  rawUserInfo: string
  machineId: string
  cosyVersion: string
  /** `Cosy-Data-Policy`：true → `agree`，否则 `disagree`。 */
  dataPolicyAgreed: boolean
  organizationId?: string | null
  organizationTags?: readonly string[]
}

/**
 * canonical bytes 精确为 `payloadB64 LF key LF unixSeconds LF encodedBody LF signedPath`
 * ——五段、四个 `\n`，**末尾没有 LF**；签名是小写 hex MD5。
 */
export function qoderCosySignature(input: {
  payloadB64: string
  key: string
  unixSeconds: string
  encodedBody: string
  signedPath: string
}): string {
  return createHash('md5')
    .update(input.payloadB64).update('\n')
    .update(input.key).update('\n')
    .update(input.unixSeconds).update('\n')
    .update(input.encodedBody).update('\n')
    .update(input.signedPath)
    .digest('hex')
}

export function cosySignedPath(url: string): string {
  try {
    const pathname = new URL(url).pathname
    return pathname.startsWith('/algo') ? pathname.slice('/algo'.length) : pathname
  } catch {
    return url
  }
}

export interface QoderCosyHeadersOptions {
  encodedBody: string
  /** 完整请求 URL（签名路径从这里剥）。 */
  url: string
  accept: string
  withContentType: boolean
  modelKey?: string
  modelSource?: string
  /** 测试缝：时钟（Unix 毫秒）。 */
  now?: number
  /**
   * 覆盖 `Cosy-ClientType`（只给「按协议族探测目录」用）。
   *
   * 上游按 (clienttype, cosy-version) 这一对决定下发哪套模型清单，探测时必须能指定用哪一族；
   * 缺省用本进程当前选定的那一族（`client-type.ts`）。
   */
  clientType?: string
  /** 测试缝：runtime fields 的熵（fixture 驱动）。 */
  entropy?: () => Buffer
  /** 测试缝：request UUID 的熵（fixture 驱动）。缺省与 runtime fields 共用一段。 */
  requestEntropy?: () => Buffer
}

/**
 * 官方最终发送层的 `Cosy-MachineOS`：`{arch}_{platform}`。
 */
export function qoderMachineOS(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  const archToken = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'aarch64' : arch === 'ia32' ? 'x86' : arch
  return archToken + '_' + platform
}

export function buildQoderCosyHeaders(
  identity: QoderCosyIdentity,
  options: QoderCosyHeadersOptions,
): Record<string, string> {
  if (identity.uid.trim() === '') throw new Error('Qoder COSY：uid 不能为空')
  const runtime = generateQoderRuntimeAuthFields(identity.rawUserInfo, options.entropy ?? defaultEntropy)
  const requestId = qoderRequestUuid((options.requestEntropy ?? options.entropy ?? defaultEntropy)())
  const unixSeconds = Math.floor((options.now ?? Date.now()) / 1000).toString()

  // 字段顺序是签名输入的一部分：version, requestId, info, cosyVersion, ideVersion。
  const payloadB64 = Buffer.from(
    '{"version":"v1","requestId":' + JSON.stringify(requestId)
      + ',"info":' + JSON.stringify(runtime.encryptUserInfo)
      + ',"cosyVersion":' + JSON.stringify(identity.cosyVersion)
      + ',"ideVersion":""}',
    'utf8',
  ).toString('base64')
  const signedPath = cosySignedPath(options.url)
  const signature = qoderCosySignature({
    payloadB64,
    key: runtime.key,
    unixSeconds,
    encodedBody: options.encodedBody,
    signedPath,
  })

  const headers: Record<string, string> = {
    Accept: options.accept,
    Authorization: 'Bearer COSY.' + payloadB64 + '.' + signature,
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Cosy-Business-Product': COSY_SCENE.businessProduct,
    'Cosy-Business-Type': COSY_SCENE.businessType,
    'Cosy-ClientType': options.clientType ?? qoderActiveClientType(),
    'Cosy-Data-Policy': identity.dataPolicyAgreed ? 'agree' : 'disagree',
    'Cosy-Date': unixSeconds,
    'Cosy-Key': runtime.key,
    'Cosy-MachineId': identity.machineId,
    'Cosy-MachineOS': qoderMachineOS(),
    'Cosy-Scene': COSY_SCENE.scene,
    'Cosy-User': identity.uid,
    'Cosy-Version': identity.cosyVersion,
    'Login-Version': COSY_LOGIN_VERSION,
  }
  if (options.withContentType) headers['Content-Type'] = 'application/json'
  const organizationId = identity.organizationId ?? ''
  if (organizationId !== '') headers['Cosy-Organization-Id'] = organizationId
  const tags = identity.organizationTags ?? []
  if (tags.length > 0) headers['Cosy-Organization-Tags'] = tags.join(',')
  if (options.modelKey !== undefined && options.modelKey !== '') {
    headers['X-Model-Key'] = options.modelKey
    headers['X-Model-Source'] = options.modelSource ?? 'system'
  }
  return headers
}

export function qoderCliMachineIdPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = (env.HOME ?? '').trim() || (env.USERPROFILE ?? '').trim() || os.homedir()
  return path.join(home, QODER_CONFIG_DIR, '.auth', QODER_MACHINE_ID_FILE)
}

export function readQoderCliMachineId(env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    const candidate = qoderCliMachineIdPath(env)
    if (!existsSync(candidate)) return null
    const value = readFileSync(candidate, 'utf8').trim()
    return value === '' ? null : value
  } catch {
    return null
  }
}

let machineIdMemo: string | null = null

/**
 * 本线路发请求用的 machine id。
 */
export function resolveQoderMachineId(env: NodeJS.ProcessEnv = process.env): string {
  if (machineIdMemo !== null) return machineIdMemo
  const fromCli = readQoderCliMachineId(env)
  if (fromCli !== null) {
    machineIdMemo = fromCli
    return fromCli
  }
  const own = machineIdPath()
  try {
    if (existsSync(own)) {
      const value = readFileSync(own, 'utf8').trim()
      if (value !== '') {
        machineIdMemo = value
        return value
      }
    }
  } catch {
  }
  const generated = randomUUID()
  machineIdMemo = generated
  void (async () => {
    try {
      await mkdir(path.dirname(own), { recursive: true })
      await writeFile(own, generated + '\n', { encoding: 'utf8', mode: 0o600 })
    } catch {
    }
  })()
  return generated
}

export function clearQoderMachineIdMemo(): void {
  machineIdMemo = null
}
