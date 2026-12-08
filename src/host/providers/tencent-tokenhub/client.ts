import type { TokenHubConnectionDto } from '../../../shared/tencent-tokenhub-contracts.ts'
import type { TokenHubCredentialStore, TokenHubSettingsStore } from './token-store.ts'
import { tokenhubChatCompletionsUrl, tokenhubHeaders } from './types.ts'
import { classifyTokenHubFailure } from './mapper.ts'
import { t } from '../../common/i18n/index.ts'
import { probeChatCompletionsConnection } from '../_openai-chat/client.ts'

export function testTokenHubConnection(store: TokenHubCredentialStore, settingsStore: TokenHubSettingsStore, fetchFn: typeof fetch = fetch): Promise<TokenHubConnectionDto> {
  return probeChatCompletionsConnection({
    model: 'tokenhub-code-latest',
    readApiKey: async () => (await store.read())?.apiKey ?? null,
    emptyKeyError: () => t('sc.apiKeyEmpty', { provider: '腾讯 TokenHub' }),
    resolveUrl: async () => tokenhubChatCompletionsUrl((await settingsStore.read()).deployment),
    headers: tokenhubHeaders,
    classifyFailure: classifyTokenHubFailure,
    missingChoicesError: () => 'TokenHub 上游应答缺少 choices。',
    fetchFn,
  })
}
