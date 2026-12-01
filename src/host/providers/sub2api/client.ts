import { sub2ApiUrl, type Sub2ApiConnectionDto } from '../../../shared/sub2api-contracts.ts'
import { SUB2API_MODELS_PATH, sub2ApiHeaders, sub2ApiSafeDetail } from './types.ts'

const MODEL_LIST_TIMEOUT_MS = 30_000

/** Read one deployment's model catalog. The key is verified by this authenticated read; no tokens are spent. */
export async function fetchSub2ApiModels(
  baseUrl: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<unknown> {
  let response: Response
  try {
    response = await fetchFn(sub2ApiUrl(baseUrl, SUB2API_MODELS_PATH), {
      method: 'GET',
      headers: sub2ApiHeaders(apiKey, false),
      signal: AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS),
    })
  } catch (error) {
    throw new Error('Sub2API 模型目录请求失败：' + sub2ApiSafeDetail(error, apiKey, 300))
  }
  if (!response.ok) {
    const detail = sub2ApiSafeDetail(await response.text().catch(() => ''), apiKey, 300)
    throw new Error('Sub2API 拒绝读取模型目录（' + response.status + '）' + (detail ? '：' + detail : '。'))
  }
  try {
    return await response.json() as unknown
  } catch {
    throw new Error('Sub2API 返回了无法解析的模型目录。')
  }
}

/** The cheapest authenticated call: lists models and reports latency, without storing the key. */
export async function testSub2ApiConnection(
  baseUrl: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<Sub2ApiConnectionDto> {
  const started = Date.now()
  try {
    const payload = await fetchSub2ApiModels(baseUrl, apiKey, fetchFn)
    const count = typeof payload === 'object' && payload !== null
      ? (Array.isArray((payload as { data?: unknown }).data) ? (payload as { data: unknown[] }).data.length
        : Array.isArray((payload as { models?: unknown }).models) ? (payload as { models: unknown[] }).models.length : 0)
      : 0
    return { connected: true, latencyMs: Date.now() - started, checkedAt: Date.now(), modelCount: count }
  } catch (error) {
    return {
      connected: false,
      latencyMs: Date.now() - started,
      checkedAt: Date.now(),
      modelCount: 0,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}