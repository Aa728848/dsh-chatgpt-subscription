import type { QianfanConnectionDto } from '../../../shared/qianfan-token-plan-contracts.ts'
import type { QianfanCredentialStore, QianfanSettingsStore } from './token-store.ts'
import { qianfanChatCompletionsUrl, qianfanHeaders } from './types.ts'
import { classifyQianfanFailure } from './mapper.ts'
import { t } from '../../common/i18n/index.ts'
import { probeChatCompletionsConnection } from '../_openai-chat/client.ts'

export function testQianfanConnection(store: QianfanCredentialStore, settingsStore: QianfanSettingsStore, fetchFn: typeof fetch = fetch): Promise<QianfanConnectionDto> {
  return probeChatCompletionsConnection({
    model: 'qianfan-code-latest',
    readApiKey: async () => (await store.read())?.apiKey ?? null,
    emptyKeyError: () => t('sc.apiKeyEmpty', { provider: '千帆 Token Plan' }),
    resolveUrl: async () => qianfanChatCompletionsUrl((await settingsStore.read()).deployment),
    headers: qianfanHeaders,
    classifyFailure: classifyQianfanFailure,
    missingChoicesError: () => '千帆 Token Plan 上游应答缺少 choices。',
    fetchFn,
  })
}
