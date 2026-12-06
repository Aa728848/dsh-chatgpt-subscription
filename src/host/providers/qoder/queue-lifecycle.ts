import { buildQoderCosyHeaders, encodeQoderBody } from './cosy.ts'
import type { QoderUpstreamCredential } from './client.ts'
import { qoderCosyIdentityOf } from './client.ts'
import type { QoderRegion } from '../../../shared/qoder-contracts.ts'
import { inferenceBaseForRegion } from './types.ts'

export interface QoderQueueComment {
  modelKey?: string
  queueType?: string
  queueCount?: number
  retryAfterSeconds?: number
}

export interface QoderQueueStatus {
  isQueued: boolean
  modelKey?: string
  queueType?: string
  queueCount?: number
  waitTime?: number
  retryAfterSeconds?: number
  serviceAvailable?: boolean
}

/**
 * 解析上游 SSE 的排队注释。
 *
 * 真机形态（qoder2api 记录）：`: Qoder queued the request for smodel
 * (this plan's queue: p3, 284 ahead); try again in 30s`。不是注释、或没有
 * queue 字样时返回 undefined；认不全字段时返回只带已认字段的对象。
 */
export function parseQoderQueueComment(line: string): QoderQueueComment | undefined {
  const text = line.trim()
  if (!text.startsWith(':') || !/queue/i.test(text)) return undefined
  const modelKey = /queued the request for\s+([^\s,;()]+)/i.exec(text)?.[1]
  const queueType = /queue:\s*([A-Za-z0-9_-]+)/i.exec(text)?.[1]
  const queueCount = /(\d+)\s+ahead/i.exec(text)?.[1]
  const retryAfterSeconds = /try again in\s+(\d+)\s*s/i.exec(text)?.[1]
  const out: QoderQueueComment = {}
  if (modelKey !== undefined && modelKey !== '') out.modelKey = modelKey
  if (queueType !== undefined) out.queueType = queueType
  if (queueCount !== undefined) {
    const n = Number(queueCount)
    if (Number.isFinite(n) && n >= 0) out.queueCount = n
  }
  if (retryAfterSeconds !== undefined) {
    const n = Number(retryAfterSeconds)
    if (Number.isFinite(n) && n >= 0) out.retryAfterSeconds = n
  }
  return Object.keys(out).length === 0 ? undefined : out
}

export interface QoderQueueLeaseOptions {
  readonly requestSetId: string
  readonly requestId: string
  readonly sessionId?: string
  readonly modelKey: string
  readonly region: QoderRegion
  readonly credentials: QoderUpstreamCredential
  readonly fetchFn: typeof fetch
  readonly now?: () => number
}

function inferenceBase(region: QoderRegion): string {
  return inferenceBaseForRegion(region).replace(/\/+$/, '') + '/algo'
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

export class QoderQueueLease {
  private active = false
  private enteredAt = 0
  private queueType: string | undefined
  private lastPollAt = 0
  private readonly now: () => number

  constructor(private readonly options: QoderQueueLeaseOptions) {
    this.now = options.now ?? Date.now
  }

  get isActive(): boolean {
    return this.active
  }

  register(queueType?: string): void {
    if (queueType !== undefined && queueType !== '') this.queueType = queueType
    if (this.active) return
    this.active = true
    this.enteredAt = this.now()
  }

  /**
   * 查询一次队列状态。默认节流 5 秒，避免每条排队注释都打一次上游；
   * 失败返回 undefined，调用方不应因此中断生成。
   */
  async poll(force = false): Promise<QoderQueueStatus | undefined> {
    if (!this.active) return undefined
    const now = this.now()
    if (!force && this.lastPollAt !== 0 && now - this.lastPollAt < 5_000) return undefined
    this.lastPollAt = now
    const query = new URLSearchParams({
      requestSetId: this.options.requestSetId,
      modelKey: this.options.modelKey,
    })
    if (this.queueType !== undefined) query.set('queueType', this.queueType)
    const url = inferenceBase(this.options.region) + '/api/v2/service/ask/queue/status?' + query.toString()
    const identity = qoderCosyIdentityOf(this.options.credentials)
    const headers = buildQoderCosyHeaders(identity, {
      encodedBody: '',
      url,
      accept: 'application/json',
      withContentType: false,
      modelKey: this.options.modelKey,
    })
    try {
      const response = await this.options.fetchFn(url, {
        method: 'GET',
        headers: {
          ...headers,
          'x-request-id': this.options.requestId,
          ...(this.options.sessionId === undefined ? {} : { 'x-session-id': this.options.sessionId }),
        },
        signal: AbortSignal.timeout(3_000),
      })
      if (!response.ok) return undefined
      const raw = await response.json().catch(() => undefined) as unknown
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
      const record = raw as Record<string, unknown>
      return {
        isQueued: record.isQueued === true,
        ...(optionalString(record.modelKey) === undefined ? {} : { modelKey: optionalString(record.modelKey) }),
        ...(optionalString(record.queueType) === undefined ? {} : { queueType: optionalString(record.queueType) }),
        ...(optionalNumber(record.queueCount) === undefined ? {} : { queueCount: optionalNumber(record.queueCount) }),
        ...(optionalNumber(record.waitTime) === undefined ? {} : { waitTime: optionalNumber(record.waitTime) }),
        ...(optionalNumber(record.retryAfterSeconds) === undefined ? {} : { retryAfterSeconds: optionalNumber(record.retryAfterSeconds) }),
        ...(typeof record.serviceAvailable === 'boolean' ? { serviceAvailable: record.serviceAvailable } : {}),
      }
    } catch {
      return undefined
    }
  }

  /**
   * 释放租约。最多等 3 秒且吞掉所有失败：释放失败只会让服务端按 TTL 回收，
   * 不能反过来影响用户这一轮的生成结果。
   */
  async finish(): Promise<void> {
    if (!this.active) return
    this.active = false
    const url = inferenceBase(this.options.region) + '/api/v2/service/ask/finish?Encode=1'
    const payload = JSON.stringify({
      model_key: this.options.modelKey,
      request_set_id: this.options.requestSetId,
      user_id: this.options.credentials.uid ?? '',
      time_consumed: Math.max(0, Math.round(this.now() - this.enteredAt)),
    })
    const body = encodeQoderBody(JSON.stringify({ payload, encodeVersion: '1' }))
    const identity = qoderCosyIdentityOf(this.options.credentials)
    const headers = buildQoderCosyHeaders(identity, {
      encodedBody: body,
      url,
      accept: 'application/json',
      withContentType: true,
      modelKey: this.options.modelKey,
    })
    try {
      await this.options.fetchFn(url, {
        method: 'POST',
        headers: {
          ...headers,
          'x-request-id': this.options.requestSetId,
          ...(this.options.sessionId === undefined ? {} : { 'x-session-id': this.options.sessionId }),
        },
        body,
        signal: AbortSignal.timeout(3_000),
      })
    } catch {
      // Server TTL will release it; finishing is best-effort by design.
    }
  }
}
