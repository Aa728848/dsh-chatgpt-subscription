import { useCallback, useMemo } from 'react'
import {
  OPENCODE_ZEN_PROTOCOLS,
  type OpenCodeZenCacheStatsDto,
  type OpenCodeZenConnectionDto,
  type OpenCodeZenReasoningEffort,
  type OpenCodeZenSettingsPatchDto,
  type OpenCodeZenStatusDto,
} from '../../../shared/opencode-zen-contracts.ts'
import { isProtocolMode } from '../../../shared/protocol-preference.ts'
import { useApiKeyLineSection } from '../../common/useApiKeyLineSection.ts'
import * as api from './api.ts'

export interface ZenSectionProps { refreshSignal?: number }

export interface ZenSectionView {
  status: OpenCodeZenStatusDto | null
  loading: boolean
  busy: string | null
  error: string | null
  connection: OpenCodeZenConnectionDto | null
  keyValue: string
  contextDrafts: Record<string, string>
  savingModel: string | null
  setKeyValue: (value: string) => void
  setContextDraft: (id: string, value: string) => void
  refresh: () => Promise<void>
  update: (patch: OpenCodeZenSettingsPatchDto) => Promise<void>
  saveKey: () => Promise<void>
  removeKey: () => Promise<void>
  testConnection: () => Promise<void>
  refreshModels: () => Promise<void>
  setDefaultEffort: (effort: OpenCodeZenReasoningEffort | null) => Promise<void>
  updateProtocol: (value: string) => Promise<void>
  toggleModel: (id: string) => void
  setAllModels: (enabled: boolean) => void
  setModelGroup: (ids: string[], enabled: boolean) => void
  saveContextWindow: (id: string) => Promise<void>
  resetContextWindow: (id: string) => Promise<void>
  resetAllContextWindows: () => Promise<void>
  resetCache: () => Promise<void>
}

/** Counts only measured requests; an empty store or zero read+missed denominator returns null rather than 0. */
export function zenCacheHitRatio(stats: OpenCodeZenCacheStatsDto | null): number | null {
  if (stats === null || stats.requests === 0) return null
  const total = stats.cacheReadTokens + stats.missedInputTokens
  return total === 0 ? null : stats.cacheReadTokens / total
}

function parseZenContextDraft(raw: string): { value: number } | { error: string } {
  const value = Number.parseInt(raw.trim(), 10)
  return Number.isSafeInteger(value) && value > 0
    ? { value }
    : { error: 'context window must be a positive integer' }
}

export function useZenSection(props: ZenSectionProps = {}): ZenSectionView {
  const base = useApiKeyLineSection<OpenCodeZenStatusDto, OpenCodeZenSettingsPatchDto, OpenCodeZenConnectionDto>({
    api,
    seedContextDrafts: false,
    poll: false,
    refreshSignal: props.refreshSignal,
    saveKeyMethod: 'POST',
    clearConnectionOnKeyChange: false,
    connectionPath: '/connection/test',
    parseContextDraft: parseZenContextDraft,
    contextBusyLabel: () => 'context',
    resetAllContextBusyLabel: 'settings',
    modelsBusyLabel: 'settings',
    skipEmptyModelGroup: false,
  })

  const refresh = useCallback(async () => {
    const next = await api.get<OpenCodeZenStatusDto>('/status')
    if (base.mountedRef.current) { base.adopt(next); base.setError(null) }
  }, [base.adopt, base.mountedRef, base.setError])

  const update = useCallback(async (patch: OpenCodeZenSettingsPatchDto) => {
    try { await base.update(patch, 'settings') } catch { /* exposed */ }
  }, [base.update])

  const refreshModels = useCallback(async () => {
    await base.runAction('models', async () => { base.adopt(await api.post<OpenCodeZenStatusDto>('/models/refresh', {})) })
  }, [base.adopt, base.runAction])

  const setDefaultEffort = useCallback(async (effort: OpenCodeZenReasoningEffort | null) => {
    await update({ defaultReasoningEffort: effort })
  }, [update])

  const updateProtocol = useCallback(async (value: string) => {
    if (!isProtocolMode(value, OPENCODE_ZEN_PROTOCOLS)) return
    await update({ protocol: value })
  }, [update])

  const toggleModel = useCallback((id: string) => {
    const models = base.status?.models ?? []
    const enabled = new Set(models.filter(model => model.enabled).map(model => model.id))
    if (enabled.has(id)) enabled.delete(id)
    else enabled.add(id)
    // An explicit selection is the only way to express all-off; null means all on.
    void update({ enabledModelIds: models.filter(model => enabled.has(model.id)).map(model => model.id) })
  }, [base.status, update])

  const resetAllContextWindows = useCallback(async () => {
    try { await base.resetAllContextWindows() } catch { /* exposed */ }
  }, [base.resetAllContextWindows])

  const { loadStatus: _loadStatus, ...publicBase } = base.view
  return useMemo(
    () => ({ ...publicBase, refresh, update, refreshModels, setDefaultEffort, updateProtocol, toggleModel, resetAllContextWindows }),
    [
      base.status, base.loading, base.busy, base.error, base.connection, base.keyValue,
      base.contextDrafts, base.savingModel, base.setKeyValue, base.setContextDraft,
      base.saveKey, base.removeKey, base.testConnection, base.setAllModels, base.setModelGroup,
      base.saveContextWindow, base.resetContextWindow, base.resetCache,
      refresh, update, refreshModels, setDefaultEffort, updateProtocol, toggleModel, resetAllContextWindows,
    ],
  )
}
