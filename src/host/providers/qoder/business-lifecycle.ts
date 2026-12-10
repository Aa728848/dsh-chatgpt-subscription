import { createHash, randomUUID } from 'node:crypto'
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
  /** 发起该 business 的账号快照；同一 request set 换号时必须能分开闭合。 */
  credentials: QoderUpstreamCredential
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
  credentials: QoderUpstreamCredential
}

const BUSINESS_RECORD_LIMIT = 512

function recordKey(id: string, credentials: QoderUpstreamCredential): string {
  const tokenScope = createHash('sha256').update(credentials.accessToken).digest('hex').slice(0, 16)
  return JSON.stringify([
    id,
    credentials.region,
    credentials.uid,
    credentials.organizationId ?? null,
    tokenScope,
  ])
}

export class QoderBusinessLifecycle {
  private readonly active = new Map<string, BusinessRecord>()
  private readonly closed = new Set<string>()

  begin(input: QoderBusinessBegin): { beginAt: number } {
    const now = (input.now ?? Date.now)()
    const key = recordKey(input.id, input.credentials)
    const existing = this.active.get(key)
    if (existing !== undefined) return { beginAt: existing.beginAt }
    if (!input.auxiliary && input.id !== '') {
      // 同一账号的旧 model 已闭合后，同一 request set 仍可开启新记录并再次闭合。
      this.closed.delete(key)
      if (this.active.size >= BUSINESS_RECORD_LIMIT) {
        const oldest = this.active.keys().next().value
        if (oldest !== undefined) this.active.delete(oldest)
      }
      this.active.set(key, {
        id: input.id,
        sessionId: input.sessionId,
        modelKey: input.modelKey,
        name: input.name,
        product: input.product,
        version: input.version,
        beginAt: now,
        credentials: { ...input.credentials },
      })
    }
    return { beginAt: now }
  }

  async finish(
    id: string,
    credentials: QoderUpstreamCredential,
    fetchFn: typeof fetch,
    stage: 'complete' | 'abort',
    now: () => number = Date.now,
  ): Promise<void> {
    const key = recordKey(id, credentials)
    if (this.closed.has(key)) return
    const record = this.active.get(key)
    if (record === undefined) return
    this.active.delete(key)
    this.closed.add(key)
    if (this.closed.size > BUSINESS_RECORD_LIMIT) {
      const oldest = this.closed.values().next().value
      if (oldest !== undefined) this.closed.delete(oldest)
    }
    const endAt = now()
    const url = inferenceBaseForRegion(record.credentials.region) + '/algo/api/v2/service/business/finish?Encode=1'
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
    const headers = buildQoderCosyHeaders(qoderCosyIdentityOf(record.credentials), {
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
