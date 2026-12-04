/** 一轮用户输入对应的 Qoder business 记录与幂等闭合。
 *
 * 同一轮工具补全共用 id/begin_at；只有普通主轮次的最终回答或中止才闭合。
 * 标题、压缩等辅助 purpose 不进入主轮次账本。
 */
import { randomUUID } from 'node:crypto'
import { buildQoderCosyHeaders, encodeQoderBody } from './cosy.ts'
import { qoderCosyIdentityOf, type QoderUpstreamCredential } from './client.ts'
import { inferenceBaseForRegion } from './types.ts'

export interface QoderBusinessBegin {
  id: string
  sessionId: string
  modelKey: string
  name: string
  product: 'cli'
  version: string
  auxiliary: boolean
  now?: () => number
}

interface BusinessRecord {
  id: string
  sessionId: string
  modelKey: string
  name: string
  product: 'cli'
  version: string
  beginAt: number
}

const BUSINESS_RECORD_LIMIT = 512

export class QoderBusinessLifecycle {
  private readonly active = new Map<string, BusinessRecord>()
  private readonly closed = new Set<string>()

  begin(input: QoderBusinessBegin): { beginAt: number } {
    const now = (input.now ?? Date.now)()
    const existing = this.active.get(input.id)
    if (existing !== undefined) return { beginAt: existing.beginAt }
    if (!input.auxiliary && input.id !== '') {
      if (this.active.size >= BUSINESS_RECORD_LIMIT) {
        const oldest = this.active.keys().next().value
        if (oldest !== undefined) this.active.delete(oldest)
      }
      this.active.set(input.id, {
        id: input.id,
        sessionId: input.sessionId,
        modelKey: input.modelKey,
        name: input.name,
        product: input.product,
        version: input.version,
        beginAt: now,
      })
    }
    return { beginAt: now }
  }

  /** 发送一次 BUSINESS_FINISH；重复闭合、辅助请求和缺失记录都是空操作。 */
  async finish(
    id: string,
    credentials: QoderUpstreamCredential,
    fetchFn: typeof fetch,
    stage: 'complete' | 'abort',
    now: () => number = Date.now,
  ): Promise<void> {
    if (this.closed.has(id)) return
    const record = this.active.get(id)
    if (record === undefined) return
    this.active.delete(id)
    this.closed.add(id)
    if (this.closed.size > BUSINESS_RECORD_LIMIT) {
      const oldest = this.closed.values().next().value
      if (oldest !== undefined) this.closed.delete(oldest)
    }
    const endAt = now()
    const url = inferenceBaseForRegion(credentials.region) + '/algo/api/v2/service/business/finish?Encode=1'
    const body = JSON.stringify({
      payload: JSON.stringify({
        event_time: endAt,
        event_type: 'BUSINESS_FINISH',
        aid: '',
        rid: randomUUID(),
        oid: '',
        yid: '',
        uid: '',
        event_data: {
          session_id: record.sessionId,
          business: {
            product: record.product,
            version: record.version,
            type: 'agent',
            id: record.id,
            model_key: record.modelKey,
            begin_at: record.beginAt,
            end_at: endAt,
            stage,
            name: record.name,
          },
        },
      }),
      encodeVersion: '1',
    })
    const encodedBody = encodeQoderBody(body)
    const headers = buildQoderCosyHeaders(qoderCosyIdentityOf(credentials), {
      encodedBody,
      url,
      accept: 'application/json',
      withContentType: true,
      modelKey: record.modelKey,
    })
    try {
      await fetchFn(url, {
        method: 'POST',
        headers,
        body: encodedBody,
        signal: AbortSignal.timeout(3_000),
      })
    } catch {
      // 答案已经交付；闭合失败由服务端 TTL 兜底，不能反向失败用户轮次。
    }
  }
}
