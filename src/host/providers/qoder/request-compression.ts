/**
 * Qoder 生成请求的可选 zstd 压缩。
 *
 * 官方客户端发出的模型请求带 `Content-Encoding: zstd`；同一段 100K token 的
 * 提示在未压缩时会把上传体积放大到数百 KB，并更容易被上游放进托管排队。
 * 这里只压缩**已经 COSY 编码后的 ASCII body**，签名仍覆盖未压缩的那份字节，
 * 因此压缩只改变传输层，不改变协议身份。
 *
 * 失败一律回到 identity：上游拒绝压缩时禁用该端点 30 分钟，避免每次请求都
 * 多打一枪；真正的错误仍由适配器按原路径分类。
 */
import * as zlib from 'node:zlib'

/** 低于这个体积不值得压缩（zstd 头与 CPU 成本会吃掉收益）。 */
export const QODER_COMPRESSION_MIN_CHARS = 4_096
/** 端点拒绝压缩后的冷却时间。 */
export const QODER_COMPRESSION_DISABLE_MS = 30 * 60_000

const disabledUntil = new Map<string, number>()

export interface QoderWireBody {
  body: string | Uint8Array
  compressed: boolean
  originalBytes: number
  sentBytes: number
}

function endpointKey(url: string): string {
  try {
    const parsed = new URL(url)
    return parsed.origin + parsed.pathname
  } catch {
    return url
  }
}

function vpcEndpoint(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/\.$/u, '')
    return host === 'vpc.qoder.com.cn' || host.endsWith('.vpc.qoder.com.cn')
  } catch {
    return false
  }
}

function compressionDisabled(key: string, now: number): boolean {
  const until = disabledUntil.get(key)
  if (until === undefined) return false
  if (now >= until) {
    disabledUntil.delete(key)
    return false
  }
  return true
}

/** 让下一次请求回到 identity；导出给适配器的拒绝路径调用。 */
export function disableQoderCompression(url: string, now: number = Date.now()): void {
  disabledUntil.set(endpointKey(url), now + QODER_COMPRESSION_DISABLE_MS)
}

export function resetQoderCompressionForTests(): void {
  disabledUntil.clear()
}

function zstdCompress(input: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const fn = (zlib as unknown as {
      zstdCompress?: (buffer: Buffer, options: unknown, callback: (error: Error | null, result: Buffer) => void) => void
    }).zstdCompress
    if (typeof fn !== 'function') {
      reject(new Error('zstd is unavailable'))
      return
    }
    const constants = zlib.constants as unknown as { ZSTD_c_compressionLevel?: number }
    const level = constants.ZSTD_c_compressionLevel
    fn(input, level === undefined ? {} : { params: { [level]: 1 } }, (error, result) => {
      if (error !== null) reject(error)
      else resolve(result)
    })
  })
}

/** 把编码后的 body 变成要发送的字节；无法压缩时原样返回字符串。 */
export async function qoderWireBody(encodedBody: string, url: string, env: NodeJS.ProcessEnv = process.env): Promise<QoderWireBody> {
  const originalBytes = Buffer.byteLength(encodedBody, 'utf8')
  const key = endpointKey(url)
  const enabled = env.DSH_QODER_REQUEST_COMPRESSION !== '0'
  if (!enabled || originalBytes < QODER_COMPRESSION_MIN_CHARS || vpcEndpoint(url)
    || compressionDisabled(key, Date.now())) {
    return { body: encodedBody, compressed: false, originalBytes, sentBytes: originalBytes }
  }
  try {
    const compressed = await zstdCompress(Buffer.from(encodedBody, 'utf8'))
    if (compressed.byteLength >= originalBytes) {
      return { body: encodedBody, compressed: false, originalBytes, sentBytes: originalBytes }
    }
    return {
      body: new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength),
      compressed: true,
      originalBytes,
      sentBytes: compressed.byteLength,
    }
  } catch {
    return { body: encodedBody, compressed: false, originalBytes, sentBytes: originalBytes }
  }
}

/** 上游是否明确拒绝了压缩信封（而不是模型/账号错误）。 */
export function isQoderCompressionRejection(status: number, text: string): boolean {
  if (status === 415) return /zstd|content[- ]encoding|compressed (?:request|body)/iu.test(text)
  if (status === 400) return /unsupported.*(?:encoding|zstd|content[- ]encoding)/iu.test(text)
  if (status === 403) {
    if (!/signature/iu.test(text)) return false
    return /(?:101|invalid)/iu.test(text)
  }
  return false
}
