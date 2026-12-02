/** 逐请求缓存观察的进程内环形缓冲；只保留最近若干条，重启清空。 */
import { createHash } from 'node:crypto'
import type { QoderCacheObservationDto } from '../../../shared/qoder-contracts.ts'

const MAX_OBSERVATIONS = 24
const observations: QoderCacheObservationDto[] = []

function shortHash(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '-'
  return createHash('sha256').update(value).digest('hex').slice(0, 8)
}

function toolNames(tools: unknown): string {
  if (!Array.isArray(tools)) return ''
  return tools
    .map((tool) => (typeof tool === 'object' && tool !== null ? (tool as { name?: unknown }).name : undefined))
    .filter((name): name is string => typeof name === 'string')
    .join(',')
}

/** 记录一条带用量的请求；没有用量帧的请求不调用。 */
export function recordQoderCacheObservation(input: {
  readonly model: string
  readonly accountId: string | null
  readonly uid: string | null
  readonly sessionId?: string
  readonly system?: string
  readonly tools?: unknown
  readonly messages: number
  readonly bodyChars: number
  readonly inputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
}): void {
  observations.push({
    at: Date.now(),
    model: input.model,
    account: shortHash(input.accountId ?? input.uid),
    session: shortHash(input.sessionId),
    system: shortHash(input.system),
    tools: shortHash(toolNames(input.tools)),
    messages: input.messages,
    bodyChars: input.bodyChars,
    inputTokens: input.inputTokens + input.cacheReadTokens + input.cacheWriteTokens,
    cacheReadTokens: input.cacheReadTokens,
    cacheWriteTokens: input.cacheWriteTokens,
  })
  while (observations.length > MAX_OBSERVATIONS) observations.shift()
}

/** 最近请求的快照（副本），最新在后。 */
export function readQoderCacheObservations(): QoderCacheObservationDto[] {
  return observations.map((item) => ({ ...item }))
}

/** 测试用：清空。 */
export function resetQoderCacheObservationsForTests(): void {
  observations.length = 0
}

