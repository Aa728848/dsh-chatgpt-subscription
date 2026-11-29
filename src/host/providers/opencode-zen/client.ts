import { OPENCODE_ZEN_PROVIDER_ID, type OpenCodeZenConnectionDto } from '../../../shared/opencode-zen-contracts.ts'
import { OPENCODE_ZEN_CHAT_URL, OPENCODE_ZEN_MODELS_URL, openCodeZenHeaders, openCodeZenSessionId, type OpenCodeZenCredentials } from './types.ts'

export class OpenCodeZenHttpError extends Error {
  readonly status: number
  readonly detail: string
  constructor(status: number, detail: string) {
    super('OpenCode Zen returned HTTP ' + status + (detail === '' ? '' : ': ' + detail))
    this.name = 'OpenCodeZenHttpError'
    this.status = status
    this.detail = detail
  }
}

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function safeDetail(text: string, credentials: OpenCodeZenCredentials | null): string {
  const key = credentials?.apiKey ?? null
  const redacted = key === null || key === '' ? text : text.split(key).join('[redacted]')
  return redacted.slice(0, 600)
}

/**
 * The listing is public: this request carries the key only when one is stored, so a
 * keyless install still gets a catalog. A 429 here is reported, never silently empty.
 */
export async function fetchOpenCodeZenModels(
  credentials: OpenCodeZenCredentials | null,
  fetchFn: typeof fetch = fetch,
): Promise<unknown[]> {
  const response = await fetchFn(OPENCODE_ZEN_MODELS_URL, {
    headers: openCodeZenHeaders(credentials),
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new OpenCodeZenHttpError(response.status, safeDetail(await response.text().catch(() => ''), credentials))
  const payload = await response.json() as unknown
  if (!isRecord(payload) || !Array.isArray(payload.data)) throw new Error('OpenCode Zen model catalog has an invalid shape')
  return payload.data
}

/** Explicit user-triggered check; status polling never calls this. */
export async function testOpenCodeZenConnection(
  credentials: OpenCodeZenCredentials | null,
  model: string,
  fetchFn: typeof fetch = fetch,
): Promise<OpenCodeZenConnectionDto> {
  const startedAt = Date.now()
  try {
    const response = await fetchFn(OPENCODE_ZEN_CHAT_URL, {
      method: 'POST',
      headers: openCodeZenHeaders(credentials, openCodeZenSessionId(undefined)),
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with OK.' }], stream: false, max_tokens: 1 }),
      signal: AbortSignal.timeout(60_000),
    })
    if (!response.ok) throw new OpenCodeZenHttpError(response.status, safeDetail(await response.text().catch(() => ''), credentials))
    const payload = await response.json() as unknown
    if (!isRecord(payload) || !Array.isArray(payload.choices)) throw new Error('OpenCode Zen response is missing choices')
    return { connected: true, latencyMs: Date.now() - startedAt, model, checkedAt: Date.now() }
  } catch (error) {
    return {
      connected: false,
      latencyMs: Date.now() - startedAt,
      model,
      checkedAt: Date.now(),
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export { OPENCODE_ZEN_PROVIDER_ID }
