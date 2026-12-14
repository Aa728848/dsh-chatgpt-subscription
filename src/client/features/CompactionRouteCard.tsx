import { useCallback, useEffect, useState } from 'react'
import type {
  CompactionCandidatesDto,
  CompactionPreferencesDto,
  SubscriptionPreferencesDto,
} from '../../shared/contracts.ts'
import { compactionTargetFor, type LocalCompactionProvider } from '../../shared/compaction-route.ts'
import { SubscriptionApi } from '../providers/codex-chatgpt/api.ts'
import { useLineDict } from '../common/line-locale.ts'
import { NS_KIMI_CODE, zh } from '../providers/kimi-code/locales.ts'

export interface CompactionRouteCardLabels {
  title: string
  hint: string
  provider: string
  model: string
  save: string
  clear: string
  change: string
  follow: string
  saved: string
  failed: string
  /** Shown when the chosen model cannot take video, so compaction would fall back. */
  noVideo: string
  /** Shown when the chosen model cannot take images, so they become placeholders. */
  noImage: string
  empty: string
}

export interface CompactionRouteCardProps {
  readonly source: LocalCompactionProvider
  readonly api: SubscriptionApi
  readonly preferences: CompactionPreferencesDto
  readonly disabled?: boolean
  readonly labels: CompactionRouteCardLabels
  readonly onSaved: (preferences: SubscriptionPreferencesDto) => void
}

export function LineCompactionRoute({ source }: { source: LocalCompactionProvider }): React.JSX.Element | null {
  const t = useLineDict(NS_KIMI_CODE, zh)
  const [api] = useState(() => new SubscriptionApi())
  const [preferences, setPreferences] = useState<CompactionPreferencesDto | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (failed) return
    let live = true
    void api.compactionPreferences().then(
      value => { if (live) setPreferences(value) },
      () => { if (live) setFailed(true) },
    )
    return () => { live = false }
  }, [api, failed])

  if (failed) return <section className="dsha-group">
    <div className="dsha-grouphead"><h3>{t.compactionRoute}</h3></div>
    <div className="dsha-pref-row">
      <span role="alert">{t.compactionRouteLoadFailed}</span>
      <button type="button" className="dsha-btn" onClick={() => setFailed(false)}>{t.compactionRouteRetry}</button>
    </div>
  </section>
  if (!preferences) return null
  return <CompactionRouteCard
    source={source}
    api={api}
    preferences={preferences}
    disabled={!preferences.writable}
    labels={{
      title: t.compactionRoute,
      hint: t.compactionRouteHint,
      provider: t.compactionRouteProvider,
      model: t.compactionRouteModel,
      save: t.compactionRouteSave,
      clear: t.compactionRouteClear,
      change: t.compactionRouteChange,
      follow: t.compactionRouteFollow,
      saved: t.compactionRouteSaved,
      failed: t.compactionRouteFailed,
      noVideo: t.compactionRouteNoVideo,
      noImage: t.compactionRouteNoImage,
      empty: t.compactionRouteEmpty,
    }}
    onSaved={setPreferences}
  />
}

/** Picks the model automatic compaction summarizes on; a model id alone belongs to no route, so both selects are needed. The directory loads on open, not on mount: the settings page is opened for unrelated reasons. */
export function CompactionRouteCard({ source, api, preferences, disabled = false, labels, onSaved }: CompactionRouteCardProps): React.JSX.Element {
  const saved = compactionTargetFor(preferences, source)
  const savedProvider = saved?.provider ?? ''
  const savedModel = saved?.model ?? ''
  const [picking, setPicking] = useState(false)
  const [candidates, setCandidates] = useState<CompactionCandidatesDto | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [provider, setProvider] = useState(savedProvider)
  const [model, setModel] = useState(savedModel)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const value = await api.compactionCandidates()
      setCandidates(value)
      setLoadError(null)
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [api])

  useEffect(() => {
    if (picking && candidates === null) void load()
  }, [picking, candidates, load])

  useEffect(() => {
    setProvider(savedProvider)
    setModel(savedModel)
  }, [savedProvider, savedModel])

  const providers = candidates?.providers ?? []
  const models = providers.find((entry) => entry.id === provider)?.models ?? []
  const selected = models.find((entry) => entry.id === model)
  const dirty = provider !== savedProvider || model !== savedModel
  const canSave = provider !== '' && model !== '' && dirty && !busy && !disabled
  // A saved route the directory no longer offers stays visible; a blank select would read as "nothing configured".
  const providerOptions = savedProvider === '' || providers.some((entry) => entry.id === savedProvider)
    ? providers
    : [{ id: savedProvider, name: savedProvider }, ...providers]
  const modelOptions = model !== '' && !models.some((entry) => entry.id === model)
    ? [{ id: model, name: model, modalities: [] as string[] }, ...models]
    : models
  const currentLabel = savedProvider === '' ? labels.follow : `${savedProvider} / ${savedModel}`

  const save = async (target: { provider: string; model: string } | null): Promise<void> => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const next = await api.updatePreferences(source === 'kimi-code'
        ? { compactionRoute: target }
        : { compactionRoutes: { [source]: target } })
      onSaved(next)
      setNotice(labels.saved)
      setPicking(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return <section className="dsha-group">
    <div className="dsha-grouphead"><h3>{labels.title}</h3></div>
    <p className="dsha-muted">{labels.hint}</p>
    <div className="dsha-pref-row">
      <div>
        <strong>{currentLabel}</strong>
      </div>
      <button
        className="dsha-btn"
        type="button"
        disabled={busy || disabled}
        onClick={() => setPicking((current) => !current)}
      >{labels.change}</button>
    </div>
    {picking ? <>
      {loadError !== null ? <p className="dsh-codex-error" role="alert">{loadError}</p> : null}
      {candidates !== null && providers.length === 0 ? <p className="dsh-codex-empty">{labels.empty}</p> : null}
      <div className="dsha-pref-row">
        <div><strong>{labels.provider}</strong></div>
        <select
          className="dsha-select"
          aria-label={labels.provider}
          value={provider}
          disabled={busy || disabled}
          onChange={(event) => { setProvider(event.currentTarget.value); setModel('') }}
        >
          <option value="">—</option>
          {providerOptions.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
        </select>
      </div>
      <div className="dsha-pref-row">
        <div><strong>{labels.model}</strong></div>
        <select
          className="dsha-select"
          aria-label={labels.model}
          value={model}
          disabled={busy || disabled || provider === ''}
          onChange={(event) => setModel(event.currentTarget.value)}
        >
          <option value="">—</option>
          {modelOptions.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
        </select>
      </div>
      {selected !== undefined && selected.modalities.length > 0 && !selected.modalities.includes('video')
        ? <p className="dsh-codex-warning">{labels.noVideo}</p>
        : null}
      {selected !== undefined && selected.modalities.length > 0 && !selected.modalities.includes('image')
        ? <p className="dsh-codex-warning">{labels.noImage}</p>
        : null}
      <div className="dsha-actions">
        <button
          className="dsha-btn dsha-btn-primary"
          type="button"
          disabled={!canSave}
          onClick={() => void save({ provider, model })}
        >{labels.save}</button>
        <button
          className="dsha-btn"
          type="button"
          disabled={busy || disabled || savedProvider === ''}
          onClick={() => void save(null)}
        >{labels.clear}</button>
      </div>
    </> : null}
    {notice !== null ? <p className="dsh-codex-success" role="status">{notice}</p> : null}
    {error !== null ? <p className="dsh-codex-error" role="alert">{labels.failed}: {error}</p> : null}
  </section>
}
