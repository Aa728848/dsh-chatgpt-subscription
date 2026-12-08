import type { XiaomiMimoConnectionDto } from '../../../shared/xiaomi-mimo-contracts.ts'
import type { XiaomiMimoCredentialStore, XiaomiMimoSettingsStore } from './token-store.ts'
import { xiaomiMimoEndpoints, xiaomiMimoHeaders, PROVIDER_NAME } from './types.ts'
import { classifyXiaomiMimoFailure } from './mapper.ts'
import { t } from '../../common/i18n/index.ts'
import { probeChatCompletionsConnection } from '../_openai-chat/client.ts'

export function testXiaomiMimoConnection(store: XiaomiMimoCredentialStore, settingsStore: XiaomiMimoSettingsStore, fetchFn: typeof fetch = fetch): Promise<XiaomiMimoConnectionDto> {
  return probeChatCompletionsConnection({
    model: 'mimo-v2.6-flash',
    readApiKey: async () => (await store.read())?.apiKey ?? null,
    emptyKeyError: () => t('sc.credentialNoApiKey', { provider: PROVIDER_NAME }),
    resolveUrl: async () => xiaomiMimoEndpoints((await settingsStore.read()).region).chatUrl,
    headers: xiaomiMimoHeaders,
    classifyFailure: classifyXiaomiMimoFailure,
    missingChoicesError: () => t('sc.emptyBody', { provider: PROVIDER_NAME }),
    tokenLimitField: 'max_completion_tokens',
    fetchFn,
  })
}
