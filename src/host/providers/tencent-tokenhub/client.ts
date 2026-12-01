import type { TokenHubConnectionDto } from '../../../shared/tencent-tokenhub-contracts.ts'
import type { TokenHubCredentialStore, TokenHubSettingsStore } from './token-store.ts'
import { tokenhubChatCompletionsUrl, tokenhubHeaders } from './types.ts'
import { classifyTokenHubFailure } from './mapper.ts'
import { t } from '../../common/i18n/index.ts'

/** Explicit user-triggered connectivity check; status polling never calls this. */
export async function testTokenHubConnection(
  store: TokenHubCredentialStore,
  settingsStore: TokenHubSettingsStore,
  fetchFn: typeof fetch = fetch,
): Promise<TokenHubConnectionDto> {
  const startedAt = Date.now()
  const model = 'tokenhub-code-latest'
  try {
    const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
    if (credentials === null) throw new Error(t('sc.apiKeyEmpty', { provider: '腾讯 TokenHub' }))
    const response = await fetchFn(tokenhubChatCompletionsUrl(settings.deployment), {
      method: 'POST',
      headers: tokenhubHeaders(credentials.apiKey),
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with OK.' }], stream: false, max_tokens: 1 }),
    })
    if (!response.ok) throw classifyTokenHubFailure(response.status, (await response.text().catch(() => '')).slice(0, 600))
    const payload = await response.json() as unknown
    if (typeof payload !== 'object' || payload === null || !Array.isArray((payload as { choices?: unknown }).choices)) {
      throw new Error('TokenHub 上游应答缺少 choices。')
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
