import type { QianfanConnectionDto } from '../../../shared/qianfan-token-plan-contracts.ts'
import type { QianfanCredentialStore, QianfanSettingsStore } from './token-store.ts'
import { qianfanChatCompletionsUrl, qianfanHeaders } from './types.ts'
import { classifyQianfanFailure } from './mapper.ts'
import { t } from '../../common/i18n/index.ts'

/** Explicit user-triggered connectivity check; status polling never calls this. */
export async function testQianfanConnection(
  store: QianfanCredentialStore,
  settingsStore: QianfanSettingsStore,
  fetchFn: typeof fetch = fetch,
): Promise<QianfanConnectionDto> {
  const startedAt = Date.now()
  const model = 'qianfan-code-latest'
  try {
    const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
    if (credentials === null) throw new Error(t('sc.apiKeyEmpty', { provider: '千帆 Token Plan' }))
    const response = await fetchFn(qianfanChatCompletionsUrl(settings.deployment), {
      method: 'POST',
      headers: qianfanHeaders(credentials.apiKey),
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with OK.' }], stream: false, max_tokens: 1 }),
    })
    if (!response.ok) throw classifyQianfanFailure(response.status, (await response.text().catch(() => '')).slice(0, 600))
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
