import type { VercelTokenPassConnectionDto } from '../../../shared/vercel-token-pass-contracts.ts'
import type { VercelTokenPassCatalogManager } from './model-catalog.ts'
import { vercelTokenPassModelOptions } from './model-catalog.ts'
import type { VercelTokenPassCredentialStore, VercelTokenPassSettingsStore } from './token-store.ts'
import { PROVIDER_NAME, VERCEL_AI_GATEWAY_CHAT_URL, vercelTokenPassHeaders } from './types.ts'
import { classifyVercelTokenPassFailure } from './mapper.ts'
import { t } from '../../common/i18n/index.ts'
import { probeChatCompletionsConnection } from '../_openai-chat/client.ts'

export function testVercelTokenPassConnection(
  store: VercelTokenPassCredentialStore,
  settingsStore: VercelTokenPassSettingsStore,
  catalog: VercelTokenPassCatalogManager,
  fetchFn: typeof fetch = fetch,
): Promise<VercelTokenPassConnectionDto> {
  return probeChatCompletionsConnection<string | null>({
    model: async () => {
      const settings = await settingsStore.read()
      await catalog.restore()
      return vercelTokenPassModelOptions(catalog.snapshot().entries, settings).find(model => model.enabled)?.id ?? null
    },
    readApiKey: async () => (await store.read())?.apiKey ?? null,
    emptyKeyError: () => t('sc.apiKeyEmpty', { provider: PROVIDER_NAME }),
    missingModelError: () => 'Vercel Token Pass has no enabled model; enable one or refresh the model catalog.',
    resolveUrl: () => VERCEL_AI_GATEWAY_CHAT_URL,
    headers: apiKey => vercelTokenPassHeaders(apiKey),
    classifyFailure: classifyVercelTokenPassFailure,
    missingChoicesError: () => t('sc.emptyBody', { provider: PROVIDER_NAME }),
    fetchFn,
  })
}
