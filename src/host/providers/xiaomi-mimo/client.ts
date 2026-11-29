import type { XiaomiMimoConnectionDto } from '../../../shared/xiaomi-mimo-contracts.ts'
import type { XiaomiMimoCredentialStore, XiaomiMimoSettingsStore } from './token-store.ts'
import { xiaomiMimoEndpoints, xiaomiMimoHeaders, PROVIDER_NAME } from './types.ts'
import { classifyXiaomiMimoFailure } from './mapper.ts'
import { t } from '../../common/i18n/index.ts'

/**
 * Explicit user-triggered connectivity check; status polling never calls this.
 * The probe model is the cheapest one the plan lists, so a check costs as little
 * quota as possible.
 */
export async function testXiaomiMimoConnection(
  store: XiaomiMimoCredentialStore,
  settingsStore: XiaomiMimoSettingsStore,
  fetchFn: typeof fetch = fetch,
): Promise<XiaomiMimoConnectionDto> {
  const startedAt = Date.now()
  const model = 'mimo-v2.6-flash'
  try {
    const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
    if (credentials === null) throw new Error(t('sc.credentialNoApiKey', { provider: PROVIDER_NAME }))
    const response = await fetchFn(xiaomiMimoEndpoints(settings.region).chatUrl, {
      method: 'POST', headers: xiaomiMimoHeaders(credentials.apiKey),
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with OK.' }], stream: false, max_completion_tokens: 1 }),
    })
    if (!response.ok) throw classifyXiaomiMimoFailure(response.status, (await response.text().catch(() => '')).slice(0, 600))
    const payload = await response.json() as unknown
    if (typeof payload !== 'object' || payload === null || !Array.isArray((payload as { choices?: unknown }).choices)) throw new Error(t('sc.emptyBody', { provider: PROVIDER_NAME }))
    return { connected: true, latencyMs: Date.now() - startedAt, model, checkedAt: Date.now() }
  } catch (error) {
    return { connected: false, latencyMs: Date.now() - startedAt, model, checkedAt: Date.now(), error: error instanceof Error ? error.message : String(error) }
  }
}
