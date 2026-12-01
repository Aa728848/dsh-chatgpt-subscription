import type { GrokConnectionDto } from '../../../shared/grok-contracts.ts'
import type { GrokCatalogManager } from './model-catalog.ts'
import type { GrokCredentialStore, GrokSettingsStore } from './token-store.ts'
import { grokChatCompletionsUrl, grokHeaders, grokResponsesUrl } from './types.ts'
import { classifyGrokFailure } from './mapper.ts'
import { t } from '../../common/i18n/index.ts'

export async function testGrokConnection(store: GrokCredentialStore, settingsStore: GrokSettingsStore, catalog: GrokCatalogManager, fetchFn: typeof fetch = fetch): Promise<GrokConnectionDto> {
  const startedAt = Date.now()
  let model: string | null = null
  try {
    const credentials = await store.read()
    if (credentials === null) throw new Error(t('sc.apiKeyEmpty', { provider: 'Grok' }))
    await settingsStore.read()
    await catalog.restore()
    const entry = catalog.snapshot().entries[0]
    model = entry?.id ?? null
    if (entry === undefined || model === null) throw new Error('Grok has no available model; refresh the catalog first.')
    const sub = credentials.mode === 'subscription'
    const token = sub ? credentials.accessToken : credentials.apiKey
    if (token === null) throw new Error(t('sc.apiKeyEmpty', { provider: 'Grok' }))
    const backend = entry.apiBackend
    const response = await fetchFn(backend === 'responses' ? grokResponsesUrl(sub) : grokChatCompletionsUrl(sub), {
      method: 'POST',
      headers: grokHeaders({ subscription: sub, token, model }),
      body: JSON.stringify(backend === 'responses'
        ? { model, input: 'Reply with OK.', stream: false, store: false, max_output_tokens: 16 }
        : { model, messages: [{ role: 'user', content: 'Reply with OK.' }], stream: false, max_tokens: 1 }),
    })
    if (!response.ok) throw classifyGrokFailure(response.status, (await response.text().catch(() => '')).slice(0, 600))
    const payload = await response.json() as unknown
    const shaped = typeof payload === 'object' && payload !== null
    if (!shaped || (backend === 'responses' ? !Array.isArray((payload as { output?: unknown }).output) : !Array.isArray((payload as { choices?: unknown }).choices))) throw new Error('Grok response had the wrong shape for ' + backend + '.')
    return { connected: true, latencyMs: Date.now() - startedAt, model, checkedAt: Date.now() }
  } catch (error) {
    return { connected: false, latencyMs: Date.now() - startedAt, model, checkedAt: Date.now(), error: error instanceof Error ? error.message : String(error) }
  }
}
