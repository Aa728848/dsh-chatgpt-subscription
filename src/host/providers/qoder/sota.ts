import type { QoderModelEntry } from './model-catalog.ts'
import type { QoderQuotaBucketDto, QoderQuotaSnapshotDto } from '../../../shared/qoder-contracts.ts'

/** Qoder 实时目录里 SOTA 模型的公开 id；精确匹配，不做大小写、前缀或后缀推断。 */
export const QODER_SOTA_MODEL_IDS: readonly string[] = ['Sonus', 'Cantus']
/** 同一批模型在上游目录里的 key；请求面可能拿 key，因此两者都要精确识别。 */
export const QODER_SOTA_UPSTREAM_KEYS: readonly string[] = ['smodel', 'cmodel']
/** 上游专属积分包内部标题；本地化文案只用于展示，不作为协议身份。 */
export const QODER_SOTA_PACKAGE_TITLE = 'sota model series'
const QODER_SOTA_PACKAGE_STATUS_ACTIVE = 'QUOTA_DETAIL_STATUS_ACTIVE'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isQoderSotaModel(model: string): boolean {
  return QODER_SOTA_MODEL_IDS.includes(model) || QODER_SOTA_UPSTREAM_KEYS.includes(model)
}

export function isQoderSotaModelEntry(entry: Pick<QoderModelEntry, 'id' | 'upstreamKey'>): boolean {
  return isQoderSotaModel(entry.id) || isQoderSotaModel(entry.upstreamKey)
}

/** 原始额度包是否就是 SOTA 专属积分；只认上游内部 title，不用描述里的 Sonus 字样推断。 */
export function isQoderSotaPackage(value: unknown): boolean {
  if (!isRecord(value) || !Array.isArray(value.displayLabels)) return false
  return value.displayLabels.some((label) => isRecord(label)
    && label.dimension === 'title'
    && typeof label.value === 'string'
    && label.value === QODER_SOTA_PACKAGE_TITLE)
}

export function isQoderSotaPackageActive(value: unknown): boolean {
  return isRecord(value)
    && value.available === true
    && value.status === QODER_SOTA_PACKAGE_STATUS_ACTIVE
}

/** 一只 SOTA 桶此刻能否承担请求；缺失、不可用、过期或读不到余额都拒绝。 */
export function isQoderSotaBucketUsable(bucket: QoderQuotaBucketDto, now: number): boolean {
  return bucket.kind === 'sota'
    && bucket.available === true
    && bucket.expiresAt !== undefined
    && bucket.expiresAt !== null
    && bucket.expiresAt > now
    && bucket.remaining !== null
    && bucket.remaining > 0
}

/** 快照里此刻仍可用的 SOTA 积分总额。 */
export function qoderSotaRemaining(snapshot: QoderQuotaSnapshotDto, now: number = Date.now()): number {
  return snapshot.buckets.reduce((total, bucket) => total + (isQoderSotaBucketUsable(bucket, now)
    ? bucket.remaining ?? 0
    : 0), 0)
}
