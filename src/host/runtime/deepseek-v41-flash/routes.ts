/**
 * 「精简思考示范」的只读目录路由。
 *
 * 设置页不能自己猜哪些供应商与模型支持示范回放：模型目录和承载方式都在宿主。
 * 这里把 LLM 注册表里的真实路线按模型识别、线路承载方式与运行期门控过滤后，
 * 只交给浏览器一份可勾选清单。
 */
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { REASONING_SEED_ROUTES_PATH, type ReasoningSeedRouteOption } from '../../../shared/reasoning-seed-models.ts'
import { isLegacyReasoningSeedModel, reasoningSeedCarriage, reasoningSeedSupport } from './reasoning-seed.ts'

/** 目录读取所需的最小 LLM 注册表面。 */
export interface ReasoningSeedCatalogReader {
  listProviders(): readonly { id?: unknown; name?: unknown }[]
  listModels(provider: string): Promise<readonly { id?: unknown; name?: unknown }[]>
}

/** 目录过滤选项。 */
export interface ReasoningSeedCatalogOptions {
  /** 运行期线路门控，例如 Command Code 只有 ZDR 路由才转发历史思考。 */
  readonly allowProvider?: (provider: string) => boolean | undefined
}

/** 目录构建结果；失败线路不影响其余线路。 */
export interface ReasoningSeedCatalogResult {
  /** 当前可选的供应商模型路线。 */
  readonly routes: readonly ReasoningSeedRouteOption[]
  /** 读取模型目录失败的供应商 id。 */
  readonly failures: readonly string[]
}

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
} satisfies OutgoingHttpHeaders

/**
 * 从 LLM 注册表构建可回放路线。
 * @param reader - 宿主 LLM 注册表。
 * @param options - 运行期线路门控。
 * @returns 路线与读取失败的供应商。
 */
export async function listReasoningSeedRoutes(
  reader: ReasoningSeedCatalogReader,
  options: ReasoningSeedCatalogOptions = {},
): Promise<ReasoningSeedCatalogResult> {
  const providers = reader.listProviders()
  const failures: string[] = []
  const groups = await Promise.all(providers.map(async (provider): Promise<ReasoningSeedRouteOption[]> => {
    const id = typeof provider.id === 'string' ? provider.id.trim() : ''
    if (id === '' || reasoningSeedCarriage(id) === undefined) return []
    try {
      if (options.allowProvider !== undefined && options.allowProvider(id) !== true) return []
    } catch {
      return []
    }
    let models: readonly { id?: unknown; name?: unknown }[]
    try {
      models = await reader.listModels(id)
    } catch {
      failures.push(id)
      return []
    }
    const providerName = typeof provider.name === 'string' && provider.name.trim() !== '' ? provider.name.trim() : id
    const seen = new Set<string>()
    const routes: ReasoningSeedRouteOption[] = []
    for (const model of models) {
      const modelId = typeof model.id === 'string' ? model.id.trim() : ''
      if (modelId === '' || seen.has(modelId)) continue
      const support = reasoningSeedSupport(id, modelId)
      if (support === undefined) continue
      seen.add(modelId)
      const modelName = typeof model.name === 'string' && model.name.trim() !== '' ? model.name.trim() : modelId
      routes.push({
        provider: id,
        providerName,
        model: modelId,
        modelName,
        ...(support.family === undefined ? {} : { family: support.family }),
        legacyDefault: support.family !== undefined && isLegacyReasoningSeedModel(support.family),
      })
    }
    return routes
  }))
  return { routes: groups.flat(), failures }
}

/**
 * 注册目录路由 `GET /api/dsh-chatgpt-subscription/reasoning-seed/routes`。
 * @param reader - 宿主 LLM 注册表。
 * @param options - 运行期线路门控。
 * @returns 可注册的 Web 路由。
 */
export function makeReasoningSeedRoutesRoute(
  reader: ReasoningSeedCatalogReader,
  options: ReasoningSeedCatalogOptions = {},
): WebRoute {
  return {
    kind: 'exact',
    path: REASONING_SEED_ROUTES_PATH,
    handler: async (_request: IncomingMessage, response: ServerResponse): Promise<void> => {
      try {
        const result = await listReasoningSeedRoutes(reader, options)
        response.writeHead(200, JSON_HEADERS)
        response.end(JSON.stringify({ ok: true, routes: result.routes, failures: result.failures }))
      } catch {
        response.writeHead(503, JSON_HEADERS)
        response.end(JSON.stringify({ ok: false, routes: [] }))
      }
    },
  }
}
