/** Shared explicit connectivity probe for single-key Chat Completions lines. */

export interface ChatConnectionProbeResult {
  connected: boolean
  latencyMs: number
  model: string
  checkedAt: number
  error?: string
}

export interface ChatConnectionProbeOptions<TModel extends string | null = string> {
  model: TModel | (() => Promise<TModel>)
  readApiKey: () => Promise<string | null>
  emptyKeyError: () => string
  missingModelError?: () => string
  resolveUrl: () => Promise<string> | string
  headers: (apiKey: string) => Record<string, string>
  classifyFailure: (status: number, body: string) => unknown
  missingChoicesError: () => string
  bodyExtra?: Record<string, unknown>
  tokenLimitField?: 'max_tokens' | 'max_completion_tokens'
  fetchFn?: typeof fetch
}

/** Explicit user-triggered connectivity check; status polling never calls this. */
export async function probeChatCompletionsConnection<
  TModel extends string | null = string,
>(options: ChatConnectionProbeOptions<TModel>): Promise<{
  connected: boolean
  latencyMs: number
  model: TModel
  checkedAt: number
  error?: string
}> {
  const startedAt = Date.now()
  let model = (typeof options.model === 'function' ? null : options.model) as TModel
  const fetchFn = options.fetchFn ?? fetch
  const tokenField = options.tokenLimitField ?? 'max_tokens'
  try {
    const apiKey = await options.readApiKey()
    if (apiKey === null) throw new Error(options.emptyKeyError())
    if (typeof options.model === 'function') {
      model = await options.model()
      if (model === null) throw new Error(options.missingModelError?.() ?? 'No available model.')
    }
    const url = await options.resolveUrl()
    const response = await fetchFn(url, {
      method: 'POST',
      headers: options.headers(apiKey),
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        stream: false,
        ...options.bodyExtra,
        [tokenField]: 1,
      }),
    })
    if (!response.ok) {
      throw options.classifyFailure(response.status, (await response.text().catch(() => '')).slice(0, 600))
    }
    const payload = await response.json() as unknown
    if (typeof payload !== 'object' || payload === null || !Array.isArray((payload as { choices?: unknown }).choices)) {
      throw new Error(options.missingChoicesError())
    }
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
