import type { ArkConnectionDto } from '../../../shared/volcengine-ark-contracts.ts'
import type { ArkCredentialStore, ArkSettingsStore } from './token-store.ts'
import { arkChatCompletionsUrl, arkHeaders } from './types.ts'
import { classifyArkFailure } from './mapper.ts'
import { t } from '../../common/i18n/index.ts'

/** Explicit user-triggered connectivity check; status polling never calls this. */
export async function testArkConnection(
  store: ArkCredentialStore,
  settingsStore: ArkSettingsStore,
  fetchFn: typeof fetch = fetch,
): Promise<ArkConnectionDto> {
  const startedAt = Date.now()
  const model = 'ark-code-latest'
  try {
    const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
    if (credentials === null) throw new Error(t('sc.apiKeyEmpty', { provider: 'Volcengine Ark' }))
    const response = await fetchFn(arkChatCompletionsUrl(settings.plan), {
      method: 'POST',
      headers: arkHeaders(credentials.apiKey),
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with OK.' }], stream: false, max_tokens: 1 }),
    })
    if (!response.ok) throw classifyArkFailure(response.status, (await response.text().catch(() => '')).slice(0, 600))
    const payload = await response.json() as unknown
    if (typeof payload !== 'object' || payload === null || !Array.isArray((payload as { choices?: unknown }).choices)) {
      throw new Error('火山方舟上游应答缺少 choices。')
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
