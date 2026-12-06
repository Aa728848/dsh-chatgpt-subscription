/**
 * GET-only overview: one request summarizes every line, while each line owns its
 * read closure and its meaning of "enabled". No secrets, so no mutation guard.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ApiEnvelope } from '../../../shared/contracts.ts'
import { HUB_OVERVIEW_PATH } from '../../../shared/hub-contracts.ts'
import type { HubOverviewDto, HubProviderSummaryDto } from '../../../shared/hub-contracts.ts'

export { HUB_OVERVIEW_PATH }

export interface HubSummarySource {
  id: string
  providerId: string
  canToggle: boolean
  read(): Promise<Omit<HubProviderSummaryDto, 'id' | 'providerId' | 'canToggle'>>
}

export const HUB_OVERVIEW_SOURCE_TIMEOUT_MS = 2_500

export interface HubOverviewRouteOptions {
  /** Per-source read ceiling so one slow provider cannot stall the overview. */
  sourceTimeoutMs?: number
}

function readWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Hub overview source timed out after ${timeoutMs}ms`)), timeoutMs)
      timer.unref?.()
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

export function registerHubOverviewRoutes(
  ctx: Context,
  sources: readonly HubSummarySource[],
  options: HubOverviewRouteOptions = {},
): () => void {
  const sourceTimeoutMs = options.sourceTimeoutMs ?? HUB_OVERVIEW_SOURCE_TIMEOUT_MS
  const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    // Read-only: reject every other method even though the router matches by path.
    if (request.method !== 'GET') {
      response.writeHead(405, { allow: 'GET', 'content-type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify({ ok: false, error: { code: 'bad-request', message: 'Method not allowed.' } }))
      return
    }
    // One failing line degrades to a placeholder card without taking the overview
    // down; every other card still answers.
    const settled = await Promise.allSettled(sources.map(async (source) => ({
      id: source.id,
      providerId: source.providerId,
      canToggle: source.canToggle,
      ...(await readWithTimeout(source.read(), sourceTimeoutMs)),
    } satisfies HubProviderSummaryDto)))
    const providers: HubProviderSummaryDto[] = settled.map((result, index) => {
      if (result.status === 'fulfilled') return result.value
      const source = sources[index]
      return {
        id: source.id,
        providerId: source.providerId,
        canToggle: source.canToggle,
        // A line without a switch is always servable; failures surface through `error`.
        enabled: !source.canToggle,
        accountCount: 0,
        authenticated: false,
        enabledModelCount: null,
        totalModelCount: null,
        error: true,
      }
    })
    const envelope: ApiEnvelope<HubOverviewDto> = { ok: true, value: { providers } }
    response.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    response.end(JSON.stringify(envelope))
  }
  return ctx.webServer.register({ kind: 'exact', path: HUB_OVERVIEW_PATH, handler })
}
