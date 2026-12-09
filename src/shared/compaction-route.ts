/**
 * 自动压缩在 `llm/stream` 处改道，因为压缩配置属于 preset，插件无法按部署
 * 持有。硬拒绝只针对无文本兜底的模态（视频）；图片会投影为占位符，只降低
 * 摘要质量而不会失败。
 */

export interface CompactionRouteTarget {
  readonly provider: string
  readonly model: string
}

export function isCompactionRouteTarget(value: unknown): value is CompactionRouteTarget {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return isNonEmptyString(record.provider) && isNonEmptyString(record.model)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export interface CompactionPayloadNeeds {
  readonly image: boolean
  readonly video: boolean
}

export interface CompactionTargetFacts {
  readonly modalities?: readonly string[] | undefined
}

/** 跳过改派压缩到异构目标模型的原因。 */
export type CompactionSkipReason = 'target-accepts-no-video' | 'origin-cache-warm'

/**
 * 未披露的模态列表表示未知而非不支持；据此拒绝会让仅未声明能力的线路全部
 * 失效。请求照常执行，真实拒绝再按错误路径回退。
 */
export function compactionSkipReason(
  facts: CompactionTargetFacts,
  needs: CompactionPayloadNeeds,
): CompactionSkipReason | undefined {
  const modalities = facts.modalities
  if (modalities === undefined) return undefined
  const accepts = new Set(modalities)
  if (needs.video && !accepts.has('video')) return 'target-accepts-no-video'
  return undefined
}

/**
 * 仅供记录结果：无法接收图片的线路会把图片替换为占位符，摘要仍会生成，但
 * 可能描述一张它没看到的截图。
 */
export function compactionRoutesImages(facts: CompactionTargetFacts): boolean {
  const modalities = facts.modalities
  if (modalities === undefined) return true
  return modalities.includes('image')
}
