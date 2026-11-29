import type { AtpConnectionDto } from '../../../shared/alibaba-token-plan-contracts.ts'
import type { AtpCredentialStore, AtpSettingsStore } from './token-store.ts'
import { atpChatCompletionsUrl, atpHeaders } from './types.ts'
import { classifyAtpFailure } from './mapper.ts'
import { t } from '../../common/i18n/index.ts'

/** Explicit user-triggered connectivity check; status polling never calls this. */
export async function testAtpConnection(
  store: AtpCredentialStore,
  settingsStore: AtpSettingsStore,
  fetchFn: typeof fetch = fetch,
): Promise<AtpConnectionDto> {
  const startedAt = Date.now()
  const model = 'qwen3.8-flash'
  try {
    const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
    if (credentials === null) throw new Error(t('sc.apiKeyEmpty', { provider: 'Alibaba Token Plan' }))
    const response = await fetchFn(atpChatCompletionsUrl(settings.deployment), {
      method: 'POST',
      headers: atpHeaders(credentials.apiKey),
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with OK.' }], stream: false, max_tokens: 1 }),
    })
    if (!response.ok) throw classifyAtpFailure(response.status, (await response.text().catch(() => '')).slice(0, 600))
    const payload = await response.json() as unknown
    if (typeof payload !== 'object' || payload === null || !Array.isArray((payload as { choices?: unknown }).choices)) {
      throw new Error('阿里云 Token Plan 上游应答缺少 choices。')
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
