import { promisify } from 'node:util'
import * as zlib from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import {
  QODER_COMPRESSION_MIN_CHARS,
  disableQoderCompression,
  isQoderCompressionRejection,
  qoderWireBody,
  resetQoderCompressionForTests,
} from '../../../src/host/providers/qoder/request-compression.ts'

const URL = 'https://api3.qoder.sh/algo/api/v2/service/pro/sse/agent_chat_generation?Encode=1'

afterEach(() => resetQoderCompressionForTests())

describe('Qoder 请求压缩', () => {
  it('小请求保持 identity；大请求压成 zstd 且解码后逐字相同', async () => {
    const small = 'a'.repeat(QODER_COMPRESSION_MIN_CHARS - 1)
    expect(await qoderWireBody(small, URL, {})).toMatchObject({ body: small, compressed: false })

    const body = 'Qoder body '.repeat(8_000)
    const wire = await qoderWireBody(body, URL, {})
    expect(wire.compressed).toBe(true)
    expect(wire.sentBytes).toBeLessThan(wire.originalBytes / 10)
    const restored = await promisify(zlib.zstdDecompress)(Buffer.from(wire.body as Uint8Array))
    expect(restored.toString('utf8')).toBe(body)
  })

  it('环境开关关闭时一个字节都不压', async () => {
    const body = 'x'.repeat(20_000)
    expect(await qoderWireBody(body, URL, { DSH_QODER_REQUEST_COMPRESSION: '0' }))
      .toMatchObject({ body, compressed: false })
  })

  it('上游拒绝后该端点回到 identity，不会每次请求都重试压缩', async () => {
    const body = 'y'.repeat(20_000)
    expect((await qoderWireBody(body, URL, {})).compressed).toBe(true)
    disableQoderCompression(URL)
    expect(await qoderWireBody(body, URL, {})).toMatchObject({ body, compressed: false })
  })

  it('只把编码协商错误认成压缩拒绝，账号/模型错误不触发回退', () => {
    expect(isQoderCompressionRejection(415, 'unsupported content-encoding zstd')).toBe(true)
    expect(isQoderCompressionRejection(400, 'Unsupported encoding: zstd')).toBe(true)
    expect(isQoderCompressionRejection(403, '{"code":101,"message":"signature invalid"}')).toBe(true)
    expect(isQoderCompressionRejection(403, '{"code":10605,"subCode":"RESOURCE_LIMIT"}')).toBe(false)
    expect(isQoderCompressionRejection(400, 'invalid model')).toBe(false)
  })
})
