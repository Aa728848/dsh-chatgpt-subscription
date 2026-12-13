import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  GrokCacheStatsDto,
  GrokCatalogRefreshDto,
  GrokConnectionDto,
  GrokLoginDto,
  GrokQuotaDto,
  GrokReasoningEffort,
  GrokSettingsUpdateDto,
  GrokStatusDto,
} from '../../../shared/grok-contracts.ts'
import {
  apiKeyCacheHitRatio,
  useApiKeyLineSection,
  type ApiKeyLineClientApi,
} from '../../common/useApiKeyLineSection.ts'
import { get, messageOf, post, request } from './api.ts'

const grokApi: ApiKeyLineClientApi = { get, post, request, messageOf }

export interface GrokSectionProps { onModelChange?: () => void }

export function selectGrokActiveAccount(status: GrokStatusDto | null) {
  const accounts = status?.accounts
  if (!Array.isArray(accounts)) return undefined
  return accounts.find(account => account.id === status?.activeAccountId) ?? accounts.find(account => account.isPrimary) ?? accounts[0]
}

/** A hit rate with a zero denominator is unknown, not 0%. */
export function grokCacheHitRatio(stats: GrokCacheStatsDto | null): number | null {
  return apiKeyCacheHitRatio(stats)
}

export function useGrokSection({ onModelChange }: GrokSectionProps = {}) {
  const [connection, setConnection] = useState<GrokConnectionDto | null>(null)
  const [cookieValue, setCookieValue] = useState('')

  const base = useApiKeyLineSection<GrokStatusDto, GrokSettingsUpdateDto, GrokConnectionDto>({
    api: grokApi,
    onModelChange,
    onKeySaved: () => setConnection(null),
  })
  const { adopt, loadStatus, runAction, setError, update } = base

  // Older host bundles may omit `accounts`; normalize to an empty list instead of crashing the hub.
  const status = useMemo<GrokStatusDto | null>(() => (
    base.status === null
      ? null
      : (Array.isArray(base.status.accounts) ? base.status : { ...base.status, accounts: [] })
  ), [base.status])

  const accountAction = useCallback(async (action: string, accountId?: string, strategy?: string) => {
    await runAction('accounts', async () => {
      adopt(await post<GrokStatusDto>('/accounts', {
        action,
        ...(accountId === undefined ? {} : { accountId }),
        ...(strategy === undefined ? {} : { strategy }),
      }))
      setConnection(null)
      onModelChange?.()
    })
  }, [adopt, onModelChange, runAction])

  const removeCredentials = useCallback(async () => {
    await runAction('remove', async () => {
      adopt(await request<GrokStatusDto>('/credentials', { method: 'DELETE' }))
      setConnection(null)
      onModelChange?.()
    })
  }, [adopt, onModelChange, runAction])

  const startLogin = useCallback(() => runAction('login', async () => {
    const next = await post<GrokLoginDto>('/login/start', {})
    await loadStatus(true)
    return next
  }), [loadStatus, runAction])

  const pollLogin = useCallback(async () => {
    try {
      const next = await post<GrokLoginDto>('/login/poll', {})
      await loadStatus(true)
      if (next.state === 'complete') onModelChange?.()
      return next
    } catch (cause) {
      setError(messageOf(cause))
      return null
    }
  }, [loadStatus, onModelChange, setError])

  const importLogin = useCallback(async () => {
    await runAction('import', async () => {
      adopt(await post<GrokStatusDto>('/login/import', {}))
      setConnection(null)
      onModelChange?.()
    })
  }, [adopt, onModelChange, runAction])

  useEffect(() => {
    if (status?.login.state !== 'pending') return
    let cancelled = false
    let timer = 0
    const tick = async () => {
      const next = await pollLogin()
      if (!cancelled && next?.state === 'pending') timer = window.setTimeout(() => { void tick() }, 5500)
    }
    timer = window.setTimeout(() => { void tick() }, 5500)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [status?.login.state, status?.login.userCode, pollLogin])

  const refreshCatalog = useCallback(async () => {
    await runAction('catalog', async () => {
      const result = await post<GrokCatalogRefreshDto>('/catalog/refresh', {})
      await loadStatus(true)
      if (result.changed) onModelChange?.()
    })
  }, [loadStatus, onModelChange, runAction])

  const testConnection = useCallback(async () => {
    await runAction('connection', async () => {
      setConnection(await post<GrokConnectionDto>('/connection', {}))
    })
  }, [runAction])

  const saveCookie = useCallback(async () => {
    const cookie = cookieValue.trim()
    if (cookie === '') return
    await runAction('cookie', async () => {
      adopt(await request<GrokStatusDto>('/cookie', { method: 'PUT', body: JSON.stringify({ cookie }) }))
      setCookieValue('')
    })
  }, [adopt, cookieValue, runAction])

  const clearCookie = useCallback(async () => {
    await runAction('cookie', async () => {
      adopt(await request<GrokStatusDto>('/cookie', { method: 'DELETE' }))
    })
  }, [adopt, runAction])

  const refreshQuota = useCallback(async () => {
    await runAction('quota', async () => {
      await get<GrokQuotaDto | null>('/quota')
      await loadStatus(true)
    })
  }, [loadStatus, runAction])

  const { removeKey: _removeKey, ...baseView } = base.view

  return {
    ...baseView,
    status,
    connection,
    setImageTools: (imageTools: boolean) => update({ imageTools }, 'media'),
    cookieValue,
    setCookieValue,
    removeCredentials,
    accountAction,
    startLogin,
    pollLogin,
    importLogin,
    refreshCatalog,
    testConnection,
    refreshQuota,
    saveCookie,
    clearCookie,
    setDefaultEffort: (defaultReasoningEffort: GrokReasoningEffort | null) => update({ defaultReasoningEffort }, 'effort'),
  }
}
