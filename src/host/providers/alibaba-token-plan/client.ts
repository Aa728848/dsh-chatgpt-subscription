import type { AtpConnectionDto } from '../../../shared/alibaba-token-plan-contracts.ts'
import type { AtpCredentialStore, AtpSettingsStore } from './token-store.ts'
import { atpChatCompletionsUrl, atpHeaders } from './types.ts'
import { classifyAtpFailure } from './mapper.ts'
import { t } from '../../common/i18n/index.ts'
import { probeChatCompletionsConnection } from '../_openai-chat/client.ts'

export function testAtpConnection(store: AtpCredentialStore, settingsStore: AtpSettingsStore, fetchFn: typeof fetch = fetch): Promise<AtpConnectionDto> {
  return probeChatCompletionsConnection({
    model: 'qwen3.8-flash',
    readApiKey: async () => (await store.read())?.apiKey ?? null,
    emptyKeyError: () => t('sc.apiKeyEmpty', { provider: 'Alibaba Token Plan' }),
    resolveUrl: async () => atpChatCompletionsUrl((await settingsStore.read()).deployment),
    headers: atpHeaders,
    classifyFailure: classifyAtpFailure,
    missingChoicesError: () => '阿里云 Token Plan 上游应答缺少 choices。',
    fetchFn,
  })
}
