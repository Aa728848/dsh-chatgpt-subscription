import { useCallback } from 'react'
import {
  CHATGPT_API_DEFAULT_BASE_URL,
  CHATGPT_API_PROVIDER_ID,
  normalizeChatGptApiBaseUrl,
  type ChatGptApiAccountSummaryDto,
  type ChatGptApiBaseUrlError,
  type ChatGptApiCacheTtl,
  type ChatGptApiConnectionDto,
  type ChatGptApiReasoningEffort,
  type ChatGptApiReasoningSummary,
  type ChatGptApiSettingsUpdateDto,
  type ChatGptApiStatusDto,
  type ChatGptApiVerbosity,
} from '../../../shared/chatgpt-api-contracts.ts'
import { usePooledApiSection } from '../../common/usePooledApiSection.ts'
import * as api from './api.ts'
import { CHATGPT_API_CLIENT_ROUTES as ROUTES } from './api.ts'

export interface ChatGptApiSectionProps { onModelChange?: () => void }

export function useChatGptApiSection({ onModelChange }: ChatGptApiSectionProps = {}) {
  const { shared, update, inFlight } = usePooledApiSection<
    ChatGptApiStatusDto, ChatGptApiAccountSummaryDto, ChatGptApiSettingsUpdateDto,
    ChatGptApiConnectionDto, ChatGptApiBaseUrlError
  >({
    api,
    routes: ROUTES,
    providerId: CHATGPT_API_PROVIDER_ID,
    defaultBaseUrl: CHATGPT_API_DEFAULT_BASE_URL,
    normalizeBaseUrl: normalizeChatGptApiBaseUrl,
    onModelChange,
    shouldNotifyModelChange: (patch) =>
      patch.enabled !== undefined || patch.enabledModelIds !== undefined || patch.baseUrl !== undefined,
  })

  const toggleModel = useCallback((id: string) => {
    const current = shared.status?.models.filter((model) => model.enabled).map((model) => model.id) ?? []
    const next = current.includes(id) ? current.filter((value) => value !== id) : [...current, id]
    void update({ enabledModelIds: next }, 'models').catch(() => undefined)
  }, [shared.status?.models, update])

  return {
    ...shared,
    toggleModel,
    setDefaultEffort: useCallback((value: ChatGptApiReasoningEffort | null) => update({ defaultReasoningEffort: value }), [update]),
    setSummary: useCallback((value: ChatGptApiReasoningSummary | null) => update({ reasoningSummary: value }), [update]),
    setVerbosity: useCallback((value: ChatGptApiVerbosity | null) => update({ verbosity: value }), [update]),
    setFastMode: useCallback((value: boolean) => update({ fastMode: value }), [update]),
    setServerCompaction: useCallback((value: boolean) => update({ serverCompaction: value }), [update]),
    setVideoRead: useCallback((value: boolean) => update({ videoRead: value }), [update]),
    setCacheTtl: useCallback((value: ChatGptApiCacheTtl) => update({ cacheTtl: value }, 'cache'), [update]),
    change: update,
    inFlight,
  }
}
