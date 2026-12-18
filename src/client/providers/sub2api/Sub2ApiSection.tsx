import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { AccountPoolSection } from '../../common/AccountPoolSection.tsx'
import { ContextWindowEditor, contextDraftsFor } from '../../common/ContextWindowEditor.tsx'
import { ModelChecklist } from '../../common/ModelChecklist.tsx'
import { createLineApi } from '../../common/line-api.ts'
import { formatCapacity, parsePositiveCapacity } from '../../common/format.ts'
import { useLineDict } from '../../common/line-locale.ts'
import { modelVendorGroup } from '../../common/model-vendors.ts'
import { LineProxySection } from '../../common/LineProxySection.tsx'
import { AccountProtocolSelect, LineProtocolSection } from '../../common/LineProtocolSection.tsx'
import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import type { AccountProtocolMode } from '../../../shared/protocol-preference.ts'
import { SUB2API_REASONING_EFFORTS, SUB2API_ROUTE_PREFIX, type Sub2ApiProtocol, type Sub2ApiReasoningEffort, type Sub2ApiResolvedProtocol, type Sub2ApiSettingsUpdateDto, type Sub2ApiStatusDto } from '../../../shared/sub2api-contracts.ts'
import { NS_SUB2API, zh } from './locales.ts'

const api = createLineApi(SUB2API_ROUTE_PREFIX, 'Sub2API')

interface Props { onModelChange?: () => void }
interface EditorState {
  accountId?: string
  baseUrl: string
  alias: string
  apiKey: string
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
function numberText(value: number): string {
  return new Intl.NumberFormat().format(value)
}
function timeText(value: number | null): string {
  return value === null ? '—' : new Date(value).toLocaleString()
}
function cacheHitRatio(stats: Sub2ApiStatusDto['cacheStats']): number | null {
  const denominator = stats.inputTokens + stats.cacheReadTokens + stats.cacheWriteTokens
  return denominator === 0 ? null : stats.cacheReadTokens / denominator
}

export function Sub2ApiSection({ onModelChange }: Props): React.JSX.Element {
  const t = useLineDict(NS_SUB2API, zh)
  const [status, setStatus] = useState<Sub2ApiStatusDto | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [editor, setEditor] = useState<EditorState | null>(null)
  const [contextDrafts, setContextDrafts] = useState<Record<string, string>>({})
  const [savingModel, setSavingModel] = useState<string | null>(null)
  const [imageModelDraft, setImageModelDraft] = useState('')
  const [imageModelOpen, setImageModelOpen] = useState(false)
  const [imageModelQuery, setImageModelQuery] = useState('')
  const [imageModelActive, setImageModelActive] = useState(-1)

  const applyStatus = useCallback((next: Sub2ApiStatusDto) => {
    setStatus(next)
    setImageModelDraft(next.imageModel ?? '')
    setContextDrafts(contextDraftsFor(next))
  }, [])
  const load = useCallback(async () => {
    try {
      setError(null)
      applyStatus(await api.get<Sub2ApiStatusDto>('/status'))
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setLoading(false)
    }
  }, [applyStatus])
  useEffect(() => { void load() }, [load])

  const commit = useCallback(async <T,>(key: string, operation: () => Promise<T>): Promise<T | undefined> => {
    try {
      setBusy(key)
      setError(null)
      return await operation()
    } catch (cause) {
      setError(errorText(cause))
      return undefined
    } finally {
      setBusy(null)
    }
  }, [])

  const saveSettings = useCallback(async (patch: Sub2ApiSettingsUpdateDto) => {
    const next = await commit('settings', () => api.post<Sub2ApiStatusDto>('/settings', patch))
    if (next !== undefined) {
      applyStatus(next)
      if (patch.imageModel === undefined) onModelChange?.()
    }
  }, [applyStatus, commit, onModelChange])

  const models = status?.models ?? []
  const enabledModels = models.filter(model => model.enabled)
  const imageModelCandidates = useMemo(() => {
    const query = imageModelQuery.trim().toLowerCase()
    if (query === '') return models
    return models.filter(model => model.id.toLowerCase().includes(query) || model.name.toLowerCase().includes(query))
  }, [imageModelQuery, models])
  const imageModelOptions = useMemo(() => [
    { id: '', name: t.imageModelUnset },
    ...imageModelCandidates.map(model => ({ id: model.id, name: model.name })),
  ], [imageModelCandidates, t.imageModelUnset])
  useEffect(() => {
    if (!imageModelOpen || imageModelActive < 0) return
    document.getElementById(`dshs2-image-model-option-${imageModelActive}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [imageModelActive, imageModelOpen])
  const cacheRatio = status === null ? null : cacheHitRatio(status.cacheStats)
  const catalog = status?.catalog
  const catalogState = catalog === undefined || catalog.fetchedAt === null
    ? t.catalogIdle
    : catalog.state === 'ready' ? t.catalogLive : t.catalogSnapshot
  const groups = useMemo(() => new Map(models.map(model => [model.id, modelVendorGroup(model.vendor ?? model.id, t.otherGroup)])), [models, t.otherGroup])
  const protocolOptions = [
    { value: 'responses', label: t.protocolResponses },
    { value: 'chat', label: t.protocolChat },
    { value: 'messages', label: t.protocolMessages },
    { value: 'gemini', label: t.protocolGemini },
  ]
  const offeredEfforts = SUB2API_REASONING_EFFORTS.filter(effort => enabledModels.some(model => model.reasoningEfforts.includes(effort)))
  const effortLabel = (effort: Sub2ApiReasoningEffort): string => ({
    none: t.effortNone, minimal: t.effortMinimal, low: t.effortLow, medium: t.effortMedium,
    high: t.effortHigh, xhigh: t.effortXhigh, max: t.effortMax,
  })[effort]

  const commitImageModel = useCallback((value: string): void => {
    const next = value.trim()
    if (next !== (status?.imageModel ?? '')) void saveSettings({ imageModel: next || null })
  }, [saveSettings, status?.imageModel])

  const selectImageModel = (id: string): void => {
    setImageModelDraft(id)
    setImageModelQuery('')
    setImageModelOpen(false)
    setImageModelActive(-1)
    commitImageModel(id)
  }

  const closeImageModel = (): void => {
    setImageModelOpen(false)
    setImageModelQuery('')
    setImageModelActive(-1)
  }

  const openAdd = (): void => setEditor({ baseUrl: status?.accounts[0]?.baseUrl ?? '', alias: '', apiKey: '' })
  const openEdit = (accountId: string): void => {
    const account = status?.accounts.find(entry => entry.id === accountId)
    if (account === undefined) return
    setEditor({ accountId, baseUrl: account.baseUrl, alias: account.alias, apiKey: '' })
  }

  const saveAccount = async (): Promise<void> => {
    if (editor === null) return
    const next = await commit('account', () => api.post<Sub2ApiStatusDto>('/accounts', {
      action: 'save',
      ...(editor.accountId === undefined ? {} : { accountId: editor.accountId }),
      baseUrl: editor.baseUrl,
      ...(editor.alias.trim() === '' ? {} : { alias: editor.alias.trim() }),
      ...(editor.apiKey.trim() === '' ? {} : { apiKey: editor.apiKey.trim() }),
    }))
    if (next !== undefined) {
      applyStatus(next)
      setEditor(null)
      onModelChange?.()
    }
  }

  const accountAction = async (action: string, accountId?: string, extra: Record<string, unknown> = {}): Promise<void> => {
    const next = await commit(action, () => api.post<Sub2ApiStatusDto>('/accounts', {
      action, ...(accountId === undefined ? {} : { accountId }), ...extra,
    }))
    if (next !== undefined) {
      applyStatus(next)
      onModelChange?.()
    }
  }

  const setModels = async (ids: string[], enabled: boolean): Promise<void> => {
    const selected = new Set(enabledModels.map(model => model.id))
    for (const id of ids) {
      if (enabled) selected.add(id)
      else selected.delete(id)
    }
    await saveSettings({ enabledModelIds: [...selected] })
  }

  const saveContext = async (id: string): Promise<void> => {
    const value = parsePositiveCapacity(contextDrafts[id] ?? '')
    if (value === null) return
    setSavingModel(id)
    await saveSettings({ contextWindowOverrides: { [id]: value } })
    setSavingModel(null)
  }
  const resetContext = async (id: string): Promise<void> => {
    setSavingModel(id)
    await saveSettings({ contextWindowOverrides: { [id]: null } })
    setSavingModel(null)
  }

  if (loading && status === null) return <div className="dsha-empty">{t.loading}</div>

  return <div className="dsha-page dshs2-page" data-provider="sub2api">
    <AccountPoolSection
      accounts={status?.accounts ?? []}
      activeAccountId={status?.activeAccountId}
      rotationStrategy={(status?.rotationStrategy ?? 'sequential') as AccountRotationStrategy}
      labels={t}
      busy={busy}
      description={t.pageDesc}
      onLogin={openAdd}
      renderLoginActions={() => <button className="dsha-btn dsha-btn-primary" disabled={busy !== null} onClick={openAdd}>{t.addAccount}</button>}
      onSetPrimary={accountId => void accountAction('set-primary', accountId)}
      onDelete={accountId => void accountAction('delete', accountId)}
      onClearCooldown={accountId => void accountAction('clear-cooldown', accountId)}
      onRelogin={accountId => void accountAction('clear-auth', accountId)}
      onSetStrategy={strategy => void accountAction('strategy', undefined, { strategy })}
      renderAccountActions={account => <button className="dsha-btn" disabled={busy !== null} onClick={() => openEdit(account.id)}>{t.editAccount}</button>}
      renderDetails={account => <>
        <span>{account.baseUrl}</span>
        <AccountProtocolSelect
          lineLabel={t.accountProtocol}
          accountLabel={account.alias || account.id}
          inheritLabel={t.protocolInherit}
          autoLabel={t.protocolAuto}
          value={status?.accountProtocols[account.id] ?? 'inherit'}
          options={protocolOptions}
          disabled={busy !== null}
          onChange={value => void saveSettings({ accountProtocols: { [account.id]: value as AccountProtocolMode<Sub2ApiResolvedProtocol> } })}
        />
        <div className="dsha-pref-row dshs2-account-video">
          <div><strong>{t.videoRead}</strong><p className="dsha-muted">{t.videoReadHint}</p></div>
          <input
            type="checkbox"
            role="switch"
            className="dsha-switch"
            aria-label={t.videoRead + ': ' + (account.alias || account.id)}
            checked={status?.accountVideoRead?.[account.id] === true}
            disabled={busy !== null || status?.enabled === false}
            onChange={event => void saveSettings({ accountVideoRead: { [account.id]: event.currentTarget.checked } })}
          />
        </div>
      </>}
      showQuota={false}
      showStrategy
    >
      {editor !== null && <div className="dshs2-editor">
        <div className="dshs2-field">
          <label htmlFor="dshs2-base-url">{t.baseUrl}</label>
          <input id="dshs2-base-url" className="dsha-select" value={editor.baseUrl} placeholder={t.baseUrlPlaceholder} disabled={busy !== null} spellCheck={false} onChange={event => setEditor({ ...editor, baseUrl: event.currentTarget.value })} />
          <p className="dsha-muted">{t.baseUrlHint}</p>
        </div>
        <div className="dshs2-field">
          <label htmlFor="dshs2-api-key">{t.apiKey}</label>
          <input id="dshs2-api-key" className="dsha-select" type="password" autoComplete="off" value={editor.apiKey} placeholder={t.apiKeyPlaceholder} disabled={busy !== null} onChange={event => setEditor({ ...editor, apiKey: event.currentTarget.value })} />
          {editor.accountId !== undefined && <p className="dsha-muted">{t.apiKeyEditHint}</p>}
        </div>
        <div className="dshs2-field">
          <label htmlFor="dshs2-alias">{t.alias}</label>
          <input id="dshs2-alias" className="dsha-select" value={editor.alias} placeholder={t.aliasPlaceholder} disabled={busy !== null} onChange={event => setEditor({ ...editor, alias: event.currentTarget.value })} />
        </div>
        <div className="dsha-actions dshs2-editor-actions">
          <button className="dsha-btn" disabled={busy !== null} onClick={() => setEditor(null)}>{t.cancel}</button>
          <button className="dsha-btn dsha-btn-primary" disabled={busy !== null || editor.baseUrl.trim() === ''} onClick={() => void saveAccount()}>{busy === 'account' ? t.savingAccount : t.saveAccount}</button>
        </div>
      </div>}
    </AccountPoolSection>

    <LineProtocolSection
      heading={t.protocolSection}
      label={t.protocol}
      hint={t.protocolHint}
      autoLabel={t.protocolAuto}
      value={status?.protocol ?? 'auto'}
      options={protocolOptions}
      disabled={busy !== null}
      onChange={value => void saveSettings({ protocol: value as Sub2ApiProtocol })}
    />

    <section className="dsha-group">
      <div className="dsha-grouphead"><h3>{t.catalogSection}</h3><button className="dsha-btn" disabled={busy !== null || !status?.authenticated} onClick={async () => {
        const next = await commit('catalog', () => api.post<Sub2ApiStatusDto>('/catalog/refresh'))
        if (next !== undefined) applyStatus(next)
      }}>{busy === 'catalog' ? t.catalogRefreshing : t.catalogRefresh}</button></div>
      <p className="dsha-muted">{t.catalogDesc}</p>
      <div className="dsha-row"><span className="dsha-label">{t.catalogSection}</span><span className="dsha-value">{catalogState} · {t.catalogCount.replace('{count}', String(catalog?.count ?? 0))}</span></div>
      <div className="dsha-row"><span className="dsha-label">{t.catalogFetchedAt.replace('{time}', '')}</span><span className="dsha-value">{timeText(catalog?.fetchedAt ?? null)}</span></div>
      {catalog?.error != null && <p className="dsha-notice">{t.catalogFailed}</p>}
      <details className="dshs2-details"><summary>{t.moreNotes}</summary><p>{t.docsLink}: <a href="https://github.com/Wei-Shaw/sub2api" target="_blank" rel="noreferrer">github.com/Wei-Shaw/sub2api</a></p></details>
    </section>

    <section className="dsha-group">
      <div className="dsha-grouphead"><h3>{t.modelsSection}</h3></div>
      <p className="dsha-muted">{t.modelsHint}</p>
      <ModelChecklist
        items={models.map(model => ({ id: model.id, name: model.name, hint: model.hint, enabled: model.enabled, group: groups.get(model.id) }))}
        busy={busy !== null}
        onToggle={(id, enabled) => void setModels([id], enabled)}
        onToggleAll={enabled => void setModels(models.map(model => model.id), enabled)}
        onToggleGroup={(ids, enabled) => void setModels(ids, enabled)}
        groupByVendor
        labels={{ selectAll: t.selectAll, clearAll: t.clearAll, list: t.modelsSection }}
      />
    </section>

    <section className="dsha-group">
      <div className="dsha-grouphead"><h3>{t.enhanced}</h3></div>
      <div className="dsha-pref-row">
        <div><strong>{t.defaultReasoningEffort}</strong><p className="dsha-muted">{t.defaultReasoningEffortHint}</p></div>
        <select className="dsha-select" aria-label={t.defaultReasoningEffort} value={status?.defaultReasoningEffort ?? ''} disabled={busy !== null} onChange={event => {
          const value = event.currentTarget.value
          void saveSettings({ defaultReasoningEffort: value === '' ? null : value as Sub2ApiReasoningEffort })
        }}>
          <option value="">{t.defaultEffortAuto}</option>
          {offeredEfforts.map(effort => <option key={effort} value={effort}>{effortLabel(effort)}</option>)}
        </select>
      </div>
    </section>

    <section className="dsha-group dshs2-media">
      <div className="dsha-grouphead"><h3>{t.mediaSection}</h3></div>
      <p className="dsha-muted">{t.mediaHint}</p>
      <div className="dsha-pref-row"><div><strong>{t.imageTools}</strong><p className="dsha-muted">{t.imageToolsHint}</p></div><input type="checkbox" role="switch" className="dsha-switch" aria-label={t.imageTools} checked={status?.imageTools === true} disabled={busy !== null || status?.enabled === false} onChange={event => void saveSettings({ imageTools: event.currentTarget.checked })} /></div>
      <div className="dsha-pref-row dshs2-media-row"><div><strong>{t.imageModel}</strong></div><div className="dshs2-model-field">
        <input
          id="dshs2-image-model"
          className="dsha-select"
          role="combobox"
          aria-label={t.imageModel}
          aria-autocomplete="list"
          aria-expanded={imageModelOpen}
          aria-controls="dshs2-image-model-options"
          aria-activedescendant={imageModelOpen && imageModelActive >= 0 ? `dshs2-image-model-option-${imageModelActive}` : undefined}
          autoComplete="off"
          spellCheck={false}
          placeholder={t.imageModelPlaceholder}
          value={imageModelDraft}
          disabled={busy !== null}
          onFocus={() => {
            setImageModelOpen(true)
            setImageModelQuery('')
            setImageModelActive(-1)
          }}
          onClick={() => {
            if (!imageModelOpen) {
              setImageModelOpen(true)
              setImageModelQuery('')
              setImageModelActive(-1)
            }
          }}
          onChange={event => {
            const value = event.currentTarget.value
            setImageModelDraft(value)
            setImageModelQuery(value)
            setImageModelOpen(true)
            setImageModelActive(-1)
          }}
          onBlur={event => {
            closeImageModel()
            commitImageModel(event.currentTarget.value)
          }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              setImageModelOpen(true)
              setImageModelActive(current => {
                const count = imageModelOptions.length
                if (count === 0) return -1
                if (current < 0) return event.key === 'ArrowDown' ? 0 : count - 1
                return (current + (event.key === 'ArrowDown' ? 1 : -1) + count) % count
              })
              return
            }
            if (event.key === 'Enter' && imageModelOpen && imageModelActive >= 0) {
              const option = imageModelOptions[imageModelActive]
              if (option !== undefined) {
                event.preventDefault()
                selectImageModel(option.id)
              }
              return
            }
            if (event.key === 'Enter') {
              event.currentTarget.blur()
              return
            }
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              setImageModelDraft(status?.imageModel ?? '')
              closeImageModel()
            }
          }}
        />
        <span className="dshs2-model-chevron" aria-hidden="true" />
        {imageModelOpen && <ul id="dshs2-image-model-options" className="dshs2-model-options" role="listbox" aria-label={t.imageModel}>
          {imageModelOptions.map((option, index) => <li
            key={option.id === '' ? '__unset__' : option.id}
            id={`dshs2-image-model-option-${index}`}
            className="dshs2-model-option"
            role="option"
            aria-selected={imageModelDraft === option.id}
            data-active={imageModelActive === index ? 'true' : undefined}
            onMouseDown={event => { event.preventDefault() }}
            onMouseEnter={() => setImageModelActive(index)}
            onClick={() => selectImageModel(option.id)}
          >
            <span className="dshs2-model-option-name">{option.name}</span>
            {option.id !== '' && option.id !== option.name && <span className="dshs2-model-option-id">{option.id}</span>}
          </li>)}
          {imageModelOptions.length === 1 && imageModelQuery.trim() !== '' && <li className="dshs2-model-empty">{t.imageModelNoMatch}</li>}
        </ul>}
      </div>
      </div>
    </section>

    <section className="dsha-group">
      <div className="dsha-grouphead"><h3>{t.contextSection}</h3></div>
      <p className="dsha-muted">{t.contextHint}</p>
      <ContextWindowEditor
        rows={enabledModels.map(model => ({ id: model.id, name: model.name, draft: contextDrafts[model.id] ?? formatCapacity(model.defaultContextWindow), meta: model.contextWindow > model.defaultContextWindow ? formatCapacity(model.contextWindow) : undefined, inputLabel: model.name, hasOverride: status?.contextWindowOverrides[model.id] !== undefined, saving: savingModel === model.id }))}
        labels={{ tokens: t.tokens, save: t.save, saving: t.saving, reset: t.reset, resetAll: t.resetAll, empty: t.contextEmpty }}
        busy={busy !== null}
        overrideCount={Object.keys(status?.contextWindowOverrides ?? {}).length}
        onDraftChange={(id, draft) => setContextDrafts(current => ({ ...current, [id]: draft }))}
        onCommit={id => void saveContext(id)}
        onReset={id => void resetContext(id)}
        onResetAll={() => void saveSettings({ contextWindowOverrides: Object.fromEntries(Object.keys(status?.contextWindowOverrides ?? {}).map(id => [id, null])) })}
      />
    </section>

    <section className="dsha-group">
      <div className="dsha-grouphead"><h3>{t.cacheSection}</h3><button className="dsha-btn" disabled={busy !== null} onClick={async () => {
        const next = await commit('cache', () => api.post<Sub2ApiStatusDto>('/cache/reset'))
        if (next !== undefined) applyStatus(next)
      }}>{t.cacheReset}</button></div>
      <p className="dsha-muted">{t.cacheDesc}</p>
      <div className="dsha-row"><span className="dsha-label">{t.cacheHitRatio}</span><span className="dsha-value">{cacheRatio === null ? t.cacheNoData : Math.round(cacheRatio * 100) + '%'}</span></div>
      <div className="dsha-row"><span className="dsha-label">{t.cacheReads}</span><span className="dsha-value">{numberText(status?.cacheStats.cacheReadTokens ?? 0)}</span></div>
      <div className="dsha-row"><span className="dsha-label">{t.cacheWrites}</span><span className="dsha-value">{numberText(status?.cacheStats.cacheWriteTokens ?? 0)}</span></div>
      <div className="dsha-row"><span className="dsha-label">{t.cacheRequests}</span><span className="dsha-value">{numberText(status?.cacheStats.requests ?? 0)}</span></div>
      <div className="dsha-row"><span className="dsha-label">{t.cacheTtl}</span><span className="dsha-value">{t.cacheTtlManaged}</span></div>
      <details className="dshs2-details"><summary>{t.moreNotes}</summary><p>{t.cacheNote}</p></details>
    </section>

    <section className="dsha-group">
      <div className="dsha-grouphead"><h3>{t.quotaSection}</h3></div>
      <div className="dsha-empty">{t.quotaUnavailable}</div>
      <details className="dshs2-details"><summary>{t.moreNotes}</summary><p>{t.quotaUnavailableHint}</p></details>
    </section>

    <LineProxySection line="sub2api" />
    {error !== null && <p className="dsha-error" role="alert">{error}</p>}
  </div>
}
