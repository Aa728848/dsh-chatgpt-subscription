/**
 * 自动压缩在 `llm/stream` 处改道，因为压缩配置属于 preset，插件无法按部署
 * 持有。硬拒绝只针对无文本兜底的模态（视频）；图片会投影为占位符，只降低
 * 摘要质量而不会失败。
 */

export interface CompactionRouteTarget {
  readonly provider: string
  readonly model: string
}

/** Only lines routed through this plugin's local text summarization opt in. Native compaction lines never inherit a target. */
export const LOCAL_COMPACTION_PROVIDERS = [
  'kimi-code', 'claude-subscription', 'minimax-code', 'command-code', 'ollama', 'glm-coding-plan',
  'step-code', 'cline-pass', 'qoder', 'opendesign', 'workbuddy-subscription', 'antigravity-acp',
  'qianwen-token-plan', 'aws-quick', 'opencode-go', 'copilot', 'volcengine-ark', 'qianfan-token-plan',
  'longcat', 'xiaomi-mimo', 'tencent-tokenhub', 'alibaba-token-plan', 'opencode-zen', 'grok', 'codearts',
  'vercel-token-pass', 'composio',
  'doubao-work',
] as const

export type LocalCompactionProvider = typeof LOCAL_COMPACTION_PROVIDERS[number]
type AdditionalSource = Exclude<LocalCompactionProvider, 'kimi-code'>
export type CompactionRoutes = Partial<Record<AdditionalSource, CompactionRouteTarget>>
export type CompactionRoutesPatch = Partial<Record<AdditionalSource, CompactionRouteTarget | null>>

export function isLocalCompactionProvider(provider: unknown): provider is LocalCompactionProvider {
  return typeof provider === 'string' && (LOCAL_COMPACTION_PROVIDERS as readonly string[]).includes(provider)
}

/** Keep the existing Kimi field as its sole source of truth, including for older clients. */
export function compactionTargetFor(
  preferences: { compactionRoute?: CompactionRouteTarget | null; compactionRoutes?: CompactionRoutes } | null,
  provider: string,
): CompactionRouteTarget | null {
  if (!isLocalCompactionProvider(provider)) return null
  const target = provider === 'kimi-code' ? preferences?.compactionRoute : preferences?.compactionRoutes?.[provider]
  return isCompactionRouteTarget(target) ? target : null
}

export function isCompactionRoutesPatch(value: unknown): value is CompactionRoutesPatch {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return Object.entries(value).every(([source, target]) =>
    isLocalCompactionProvider(source) && source !== 'kimi-code' && (target === null || isCompactionRouteTarget(target)))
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
