import { useCallback, useEffect, useRef, useState } from 'react'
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
import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import { contextDraftsFor } from '../../common/ContextWindowEditor.tsx'
import { parsePositiveCapacity } from '../../common/format.ts'
import { CHATGPT_API_CLIENT_ROUTES as ROUTES, get, messageOf, post } from './api.ts'

export interface ChatGptApiSectionProps { onModelChange?: () => void }

function isStatus(value: unknown): value is ChatGptApiStatusDto {
  if (typeof value !== 'object' || value === null) return false
  const record = value as { providerId?: unknown; models?: unknown }
  return record.providerId === CHATGPT_API_PROVIDER_ID && Array.isArray(record.models)
}

export function useChatGptApiSection({ onModelChange }: ChatGptApiSectionProps = {}) {
  const [status, setStatus] = useState<ChatGptApiStatusDto | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [connection, setConnection] = useState<ChatGptApiConnectionDto | null>(null)
  const [accountFormOpen, setAccountFormOpen] = useState(false)
  const [editingAccountId, setEditingAccountId] = useState<string | null>(null)
  const [aliasValue, setAliasValue] = useState('')
  const [keyValue, setKeyValue] = useState('')
  const [endpointDraft, setEndpointDraftState] = useState('')
  const [endpointError, setEndpointError] = useState<ChatGptApiBaseUrlError | null>(null)
  const [contextDrafts, setContextDrafts] = useState<Record<string, string>>({})
  const [capacityInvalid, setCapacityInvalid] = useState(false)
  const [savingModel, setSavingModel] = useState<string | null>(null)
  const inFlight = useRef(0)
  const seededDrafts = useRef<Record<string, string>>({})
  const adopt = useCallback((next: ChatGptApiStatusDto, keepTypedDrafts = false) => {
    const seeded = contextDraftsFor({ models: next.models, contextWindowOverrides: next.contextWindowOverrides })
    const previous = seededDrafts.current
    seededDrafts.current = seeded
    setStatus(next)
    setContextDrafts(keepTypedDrafts
      ? current => Object.fromEntries(Object.entries(seeded).map(([id, draft]) => [id, id in current && current[id] !== previous[id] ? current[id] : draft]))
      : seeded)
  }, [])
  const loadStatus = useCallback(async (quiet = false) => {
    if (!quiet) setError(null)
    inFlight.current += 1
    try {
      const next = await get<ChatGptApiStatusDto>(ROUTES.status)
      adopt(next)
    } catch (cause) { if (!quiet) setError(messageOf(cause)) }
    finally { inFlight.current -= 1; setLoading(false) }
  }, [adopt])
  useEffect(() => {
    void loadStatus()
    const visible = () => { if (document.visibilityState === 'visible') void loadStatus(true) }
    const timer = window.setInterval(visible, 60_000)
    document.addEventListener('visibilitychange', visible)
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', visible) }
  }, [loadStatus])
  const settle = useCallback((value: unknown) => {
    if (isStatus(value)) adopt(value)
    else void loadStatus(true)
  }, [adopt, loadStatus])
  const update = useCallback(async (patch: ChatGptApiSettingsUpdateDto, label = 'settings') => {
    setBusy(label); setError(null); setCapacityInvalid(false)
    try {
      const next = await post<ChatGptApiStatusDto>(ROUTES.settings, patch)
      adopt(next)
      if (patch.enabled !== undefined || patch.enabledModelIds !== undefined || patch.baseUrl !== undefined) onModelChange?.()
      return next
    } catch (cause) { setError(messageOf(cause)); throw cause }
    finally { setBusy(null) }
  }, [adopt, onModelChange])
  const openAddAccount = useCallback(() => {
    setAccountFormOpen(true); setEditingAccountId(null); setAliasValue(''); setKeyValue('')
    setEndpointDraftState(status?.defaultBaseUrl ?? CHATGPT_API_DEFAULT_BASE_URL); setEndpointError(null); setConnection(null)
  }, [status?.defaultBaseUrl])
  const openEditAccount = useCallback((account: ChatGptApiAccountSummaryDto) => {
    setAccountFormOpen(true); setEditingAccountId(account.id); setAliasValue(account.alias); setKeyValue('')
    setEndpointDraftState(account.baseUrl); setEndpointError(null); setConnection(null)
  }, [])
  const cancelAccountForm = useCallback(() => {
    setAccountFormOpen(false); setEditingAccountId(null); setAliasValue(''); setKeyValue(''); setEndpointError(null)
  }, [])
  const saveAccount = useCallback(async () => {
    const normalized = normalizeChatGptApiBaseUrl(endpointDraft)
    if (!normalized.ok) { setEndpointError(normalized.reason); return }
    if (editingAccountId === null && keyValue.trim() === '') return
    setBusy('account'); setError(null); setEndpointError(null)
    try {
      const value = await post<unknown>(ROUTES.accounts, {
        action: 'save',
        ...(editingAccountId === null ? {} : { accountId: editingAccountId }),
        alias: aliasValue,
        baseUrl: normalized.value,
        ...(keyValue.trim() === '' ? {} : { apiKey: keyValue.trim() }),
      })
      settle(value); cancelAccountForm(); setConnection(null); onModelChange?.()
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [aliasValue, cancelAccountForm, editingAccountId, endpointDraft, keyValue, onModelChange, settle])
  const accountAction = useCallback(async (action: string, accountId: string) => {
    setBusy(action + '-' + accountId); setError(null)
    try {
      settle(await post<unknown>(ROUTES.accounts, { action, accountId }))
      if (action === 'delete' && editingAccountId === accountId) cancelAccountForm()
      setConnection(null)
      if (action === 'set-primary' || action === 'delete') onModelChange?.()
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [cancelAccountForm, editingAccountId, onModelChange, settle])
  const setStrategy = useCallback(async (rotationStrategy: AccountRotationStrategy) => {
    setBusy('strategy'); setError(null)
    try { settle(await post<unknown>(ROUTES.accounts, { action: 'strategy', strategy: rotationStrategy })) }
    catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [settle])
  const testConnection = useCallback(async (accountId?: string) => {
    setBusy(accountId === undefined ? 'connection' : 'connection-' + accountId); setError(null)
    try { setConnection(await post<ChatGptApiConnectionDto>(ROUTES.test, accountId === undefined ? {} : { accountId })) }
    catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [])
  const refreshCatalog = useCallback(async () => {
    setBusy('catalog'); setError(null)
    try { settle(await post<unknown>(ROUTES.catalogRefresh, {})) }
    catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(null) }
  }, [settle])
  const toggleModel = useCallback((id: string) => {
    const current = status?.models.filter(model => model.enabled).map(model => model.id) ?? []
    const next = current.includes(id) ? current.filter(value => value !== id) : [...current, id]
    void update({ enabledModelIds: next }, 'models').catch(() => undefined)
  }, [status?.models, update])
  const setAllModels = useCallback((enabled: boolean) => {
    void update({ enabledModelIds: enabled ? (status?.models.map(model => model.id) ?? []) : [] }, 'models').catch(() => undefined)
  }, [status?.models, update])
  const setDefaultEffort = useCallback((value: ChatGptApiReasoningEffort | null) => update({ defaultReasoningEffort: value }), [update])
  const setSummary = useCallback((value: ChatGptApiReasoningSummary | null) => update({ reasoningSummary: value }), [update])
  const setVerbosity = useCallback((value: ChatGptApiVerbosity | null) => update({ verbosity: value }), [update])
  const setFastMode = useCallback((value: boolean) => update({ fastMode: value }), [update])
  const setServerCompaction = useCallback((value: boolean) => update({ serverCompaction: value }), [update])
  const setCacheTtl = useCallback((value: ChatGptApiCacheTtl) => update({ cacheTtl: value }, 'cache'), [update])
  const setContextDraft = useCallback((id: string, value: string) => {
    setContextDrafts(current => ({ ...current, [id]: value }))
  }, [])
  const saveContextWindow = useCallback(async (id: string) => {
    const value = parsePositiveCapacity(contextDrafts[id] ?? '')
    if (value === null) { setCapacityInvalid(true); return }
    setCapacityInvalid(false); setSavingModel(id)
    try { await update({ contextWindowOverrides: { [id]: value } }, 'context') }
    finally { setSavingModel(null) }
  }, [contextDrafts, update])
  const resetContextWindow = useCallback(async (id: string) => {
    setSavingModel(id)
    try { await update({ contextWindowOverrides: { [id]: null } }, 'context') }
    finally { setSavingModel(null) }
  }, [update])
  const resetAllContextWindows = useCallback(async () => {
    const overrides = Object.fromEntries((status?.models ?? []).map(model => [model.id, null]))
    await update({ contextWindowOverrides: overrides }, 'context')
  }, [status?.models, update])
  return {
    status, loading, busy, error, connection, accountFormOpen, editingAccountId, aliasValue, keyValue,
    endpointDraft, endpointError, contextDrafts, capacityInvalid, savingModel,
    setAliasValue, setKeyValue, setEndpointDraft: setEndpointDraftState, setContextDraft,
    openAddAccount, openEditAccount, cancelAccountForm, saveAccount, accountAction, setStrategy,
    testConnection, refreshCatalog, toggleModel, setAllModels, setDefaultEffort, setSummary,
    setVerbosity, setFastMode, setServerCompaction, setCacheTtl, saveContextWindow, resetContextWindow, resetAllContextWindows,
    change: update, inFlight,
  }
}
