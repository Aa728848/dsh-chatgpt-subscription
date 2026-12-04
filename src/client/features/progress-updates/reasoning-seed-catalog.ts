/**
 * 浏览器侧读取「精简思考示范」的供应商模型目录。
 *
 * 目录由宿主按 LLM 注册表生成；这里只做同源请求与结构校验，不在客户端重复
 * 判断模型能力，避免两套识别规则漂移。
 */
import {
  REASONING_SEED_ROUTES_RELATIVE_PATH,
  isReasoningSeedRouteOption,
  reasoningSeedTargetKey,
  type ReasoningSeedRouteOption,
} from '../../../shared/reasoning-seed-models.ts'

/**
 * 解析目录响应；坏条目被丢弃，而不是让整个设置页报错。
 * @param body - 宿主响应 JSON。
 * @returns 去重后的可回放路线。
 */
export function parseReasoningSeedRoutesResponse(body: unknown): ReasoningSeedRouteOption[] {
  if (typeof body !== 'object' || body === null) return []
  const routes = (body as { routes?: unknown }).routes
  if (!Array.isArray(routes)) return []
  const seen = new Set<string>()
  const out: ReasoningSeedRouteOption[] = []
  for (const entry of routes) {
    if (!isReasoningSeedRouteOption(entry)) continue
    const key = reasoningSeedTargetKey(entry)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      provider: entry.provider,
      providerName: entry.providerName,
      model: entry.model,
      modelName: entry.modelName,
      ...(entry.family === undefined ? {} : { family: entry.family }),
      legacyDefault: entry.legacyDefault,
    })
  }
  return out
}

/** 目录请求的上限；上游目录卡住时设置页仍能退出加载态。 */
export const REASONING_SEED_CATALOG_TIMEOUT_MS = 20_000

/**
 * 读取宿主当前可用的示范回放路线。
 * @param fetchImpl - 可注入的 fetch，缺省使用全局实现。
 * @returns 已校验的路线列表。
 */
export async function fetchReasoningSeedRoutes(
  fetchImpl: typeof globalThis.fetch | undefined = globalThis.fetch,
): Promise<readonly ReasoningSeedRouteOption[]> {
  if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable')
  const controller = new AbortController()
  const timeout = globalThis.setTimeout(() => { controller.abort() }, REASONING_SEED_CATALOG_TIMEOUT_MS)
  try {
    const response = await fetchImpl(REASONING_SEED_ROUTES_RELATIVE_PATH, {
      method: 'GET',
      headers: { accept: 'application/json' },
      credentials: 'same-origin',
      signal: controller.signal,
    })
    if (!response.ok) throw new Error(`reasoning seed catalog returned ${response.status}`)
    return parseReasoningSeedRoutesResponse(await response.json())
  } finally {
    globalThis.clearTimeout(timeout)
  }
}
