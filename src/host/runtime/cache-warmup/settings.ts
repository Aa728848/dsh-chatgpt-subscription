// 设置字段是 volatile 活引用，解析函数每次都重新调用；缓存一次会让同一会话内开关失效。

export const CACHE_WARMUP_SETTING = 'cacheWarmup'

export const CACHE_WARMUP_RETRIEVAL_SETTING = 'cacheWarmupRetrieval'

export const CACHE_WARMUP_SETTING_DESCRIPTION =
  '将超大工具输出转为按需补读的摘要预览，降低上下文占用（仅影响新产生的结果）。'

export const CACHE_WARMUP_RETRIEVAL_SETTING_DESCRIPTION =
  '将检索类大文件、网页和搜索输出转为大纲预览并按需补读（仅影响新产生的结果）。'

export interface CacheWarmupSettings {
  enabled: boolean
  retrievalEnabled?: boolean
  providers?: readonly string[]
}

export const DEFAULT_CACHE_WARMUP_SETTINGS: CacheWarmupSettings = {
  enabled: true,
  retrievalEnabled: true,
  providers: ['kimi-code'],
}

interface ConfigRef<T> {
  get(): T | undefined
}

export type CacheWarmupConfigField<T> = ConfigRef<T> | T | undefined

export interface CacheWarmupConfigFields {
  cacheWarmup?: CacheWarmupConfigField<boolean>
  cacheWarmupRetrieval?: CacheWarmupConfigField<boolean>
  cacheWarmupProviders?: CacheWarmupConfigField<readonly string[]>
}

export function readCacheWarmupConfigField<T>(field: CacheWarmupConfigField<T>): T | undefined {
  if (field === undefined || field === null) return undefined
  if (typeof field === 'object' && typeof (field as ConfigRef<T>).get === 'function') {
    return (field as ConfigRef<T>).get()
  }
  return field as T
}

export function resolveCacheWarmupSettings(config?: CacheWarmupConfigFields): CacheWarmupSettings {
  const enabled = readCacheWarmupConfigField(config?.cacheWarmup)
  const retrievalEnabled = readCacheWarmupConfigField(config?.cacheWarmupRetrieval)
  const configuredProviders = readCacheWarmupConfigField(config?.cacheWarmupProviders)
  const providers = configuredProviders === undefined
    ? DEFAULT_CACHE_WARMUP_SETTINGS.providers
    : [...new Set(configuredProviders.map(provider => provider.trim()).filter(provider => provider !== ''))]
  // 两个开关都只有明确 false 才关闭；provider 空列表是有意的全关。
  return { enabled: enabled !== false, retrievalEnabled: retrievalEnabled !== false, providers }
}
