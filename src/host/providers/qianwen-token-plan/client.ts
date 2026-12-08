import type { QianwenConnectionDto } from '../../../shared/qianwen-token-plan-contracts.ts'
import type { QianwenCredentialStore } from './token-store.ts'
import { QIANWEN_CHAT_COMPLETIONS_URL, qianwenHeaders } from './types.ts'
import { classifyQianwenFailure } from './mapper.ts'
import { t } from '../../common/i18n/index.ts'
import { probeChatCompletionsConnection } from '../_openai-chat/client.ts'

export function testQianwenConnection(store: QianwenCredentialStore, fetchFn: typeof fetch = fetch): Promise<QianwenConnectionDto> {
  return probeChatCompletionsConnection({
    model: 'qwen4-max',
    readApiKey: async () => (await store.read())?.apiKey ?? null,
    emptyKeyError: () => t('qwen.notConfigured'),
    resolveUrl: () => QIANWEN_CHAT_COMPLETIONS_URL,
    headers: qianwenHeaders,
    classifyFailure: classifyQianwenFailure,
    missingChoicesError: () => t('qwen.responseMissingChoices'),
    bodyExtra: { enable_thinking: false },
    tokenLimitField: 'max_completion_tokens',
    fetchFn,
  })
}
