import type { LongcatConnectionDto } from '../../../shared/longcat-contracts.ts'
import type { LongcatCatalogManager } from './model-catalog.ts'
import type { LongcatCredentialStore, LongcatSettingsStore } from './token-store.ts'
import { longcatChatCompletionsUrl, longcatHeaders } from './types.ts'
import { classifyLongcatFailure } from './mapper.ts'
import { t } from '../../common/i18n/index.ts'
import { probeChatCompletionsConnection } from '../_openai-chat/client.ts'

export function testLongcatConnection(
  store: LongcatCredentialStore,
  settingsStore: LongcatSettingsStore,
  catalog: LongcatCatalogManager,
  fetchFn: typeof fetch = fetch,
): Promise<LongcatConnectionDto> {
  return probeChatCompletionsConnection<string | null>({
    model: async () => {
      await settingsStore.read()
      await catalog.restore()
      return catalog.snapshot().entries[0]?.id ?? null
    },
    readApiKey: async () => (await store.read())?.apiKey ?? null,
    emptyKeyError: () => t('sc.apiKeyEmpty', { provider: 'LongCat' }),
    missingModelError: () => 'LongCat 没有可用模型，先刷新模型目录。',
    resolveUrl: longcatChatCompletionsUrl,
    headers: longcatHeaders,
    classifyFailure: classifyLongcatFailure,
    missingChoicesError: () => 'LongCat 上游应答缺少 choices。',
    fetchFn,
  })
}
