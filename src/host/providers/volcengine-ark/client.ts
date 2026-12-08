import type { ArkConnectionDto } from '../../../shared/volcengine-ark-contracts.ts'
import type { ArkCredentialStore, ArkSettingsStore } from './token-store.ts'
import { arkChatCompletionsUrl, arkHeaders } from './types.ts'
import { classifyArkFailure } from './mapper.ts'
import { t } from '../../common/i18n/index.ts'
import { probeChatCompletionsConnection } from '../_openai-chat/client.ts'

export function testArkConnection(store: ArkCredentialStore, settingsStore: ArkSettingsStore, fetchFn: typeof fetch = fetch): Promise<ArkConnectionDto> {
  return probeChatCompletionsConnection({
    model: 'ark-code-latest',
    readApiKey: async () => (await store.read())?.apiKey ?? null,
    emptyKeyError: () => t('sc.apiKeyEmpty', { provider: 'Volcengine Ark' }),
    resolveUrl: async () => arkChatCompletionsUrl((await settingsStore.read()).plan),
    headers: arkHeaders,
    classifyFailure: classifyArkFailure,
    missingChoicesError: () => '火山方舟上游应答缺少 choices。',
    fetchFn,
  })
}
