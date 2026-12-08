import { useCallback } from 'react'
import {
  CLAUDE_API_DEFAULT_BASE_URL,
  CLAUDE_API_PROVIDER_ID,
  normalizeClaudeApiBaseUrl,
  type ClaudeApiAccountSummaryDto,
  type ClaudeApiBaseUrlError,
  type ClaudeApiCacheTtl,
  type ClaudeApiConnectionDto,
  type ClaudeApiReasoningEffort,
  type ClaudeApiSettingsUpdateDto,
  type ClaudeApiStatusDto,
} from '../../../shared/claude-api-contracts.ts'
import { usePooledApiSection } from '../../common/usePooledApiSection.ts'
import * as api from './api.ts'
import { CLAUDE_API_CLIENT_ROUTES as ROUTES } from './api.ts'

export interface ClaudeApiSectionProps { onModelChange?: () => void }

// The host refreshes the real catalog asynchronously after account save or refresh while regular polling is 60 s apart.
const FOLLOW_UP_READ_DELAYS_MS = [2_000, 6_000] as const

export function useClaudeApiSection({ onModelChange }: ClaudeApiSectionProps = {}) {
  const { shared, update } = usePooledApiSection<
    ClaudeApiStatusDto, ClaudeApiAccountSummaryDto, ClaudeApiSettingsUpdateDto,
    ClaudeApiConnectionDto, ClaudeApiBaseUrlError
  >({
    api,
    routes: ROUTES,
    providerId: CLAUDE_API_PROVIDER_ID,
    defaultBaseUrl: CLAUDE_API_DEFAULT_BASE_URL,
    normalizeBaseUrl: normalizeClaudeApiBaseUrl,
    onModelChange,
    serializeChanges: true,
    followUpDelaysMs: FOLLOW_UP_READ_DELAYS_MS,
    shouldNotifyModelChange: (patch) =>
      patch.enabled !== undefined || patch.enabledModelIds !== undefined
      || patch.defaultReasoningEffort !== undefined || patch.baseUrl !== undefined,
    reloadAfterTest: true,
    notifyOnCatalogRefresh: true,
    clearErrorsOnDraftChange: true,
    requireStatusForModelToggle: true,
    contextBusyLabel: (id) => 'context:' + id,
    swallowContextErrors: true,
    resetAllOverridesOnly: true,
  })

  const toggleModel = useCallback((id: string, enabled: boolean) => {
    if (shared.status === null) return
    const ids = shared.status.models.filter((model) => (model.id === id ? enabled : model.enabled)).map((model) => model.id)
    void update({ enabledModelIds: ids }, 'models').catch(() => undefined)
  }, [shared.status, update])

  return {
    ...shared,
    update,
    toggleModel,
    setDefaultEffort: (defaultReasoningEffort: ClaudeApiReasoningEffort | null) => update({ defaultReasoningEffort }, 'effort'),
    setCacheTtl: (cacheTtl: ClaudeApiCacheTtl) => update({ cacheTtl }, 'options'),
    setSubagentCacheTtl: (subagentCacheTtl: ClaudeApiCacheTtl) => update({ subagentCacheTtl }, 'options'),
    setFastMode: (fastMode: boolean) => update({ fastMode }, 'options'),
    setServerCompaction: (serverCompaction: boolean) => update({ serverCompaction }, 'options'),
    setAutoCompactSubagents: (autoCompactSubagents: boolean) => update({ autoCompactSubagents }, 'options'),
    setAutoCompactAfterTasks: (autoCompactAfterTasks: boolean) => update({ autoCompactAfterTasks }, 'options'),
  }
}
