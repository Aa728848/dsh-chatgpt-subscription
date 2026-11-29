import type { LongcatConnectionDto } from '../../../shared/longcat-contracts.ts'
import type { LongcatCatalogManager } from './model-catalog.ts'
import type { LongcatCredentialStore, LongcatSettingsStore } from './token-store.ts'
import { longcatChatCompletionsUrl, longcatHeaders } from './types.ts'
import { classifyLongcatFailure } from './mapper.ts'
import { t } from '../../common/i18n/index.ts'

/** Explicit user-triggered connectivity check; status polling never calls this. */
export async function testLongcatConnection(
  store: LongcatCredentialStore,
  settingsStore: LongcatSettingsStore,
  catalog: LongcatCatalogManager,
  fetchFn: typeof fetch = fetch,
): Promise<LongcatConnectionDto> {
  const startedAt = Date.now()
  let model: string | null = null
  try {
    const credentials = await store.read()
    if (credentials === null) throw new Error(t('sc.apiKeyEmpty', { provider: 'LongCat' }))
    await settingsStore.read()
    await catalog.restore()
    const snapshot = catalog.snapshot()
    model = snapshot.entries[0]?.id ?? null
    if (model === null) throw new Error('LongCat 没有可用模型，先刷新模型目录。')
    const response = await fetchFn(longcatChatCompletionsUrl(), {
      method: 'POST',
      headers: longcatHeaders(credentials.apiKey),
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with OK.' }], stream: false, max_tokens: 1 }),
    })
    if (!response.ok) throw classifyLongcatFailure(response.status, (await response.text().catch(() => '')).slice(0, 600))
    const payload = await response.json() as unknown
    if (typeof payload !== 'object' || payload === null || !Array.isArray((payload as { choices?: unknown }).choices)) {
      throw new Error('LongCat 上游应答缺少 choices。')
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

