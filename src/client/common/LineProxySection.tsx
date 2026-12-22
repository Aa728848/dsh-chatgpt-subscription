/** Per-line proxy card: mode, custom address and the host-wide bypass list shared by every line. */
import React, { useCallback, useEffect, useState } from 'react'
import type {
  ApiEnvelope,
  LineProxyConfigDto,
  LineProxyProviderId,
  LineProxiesDto,
  ProxyMode,
  SubscriptionPreferencesDto,
  SubscriptionPreferencesUpdateDto,
} from '../../shared/contracts.ts'
import { KEEP_PROXY_CREDENTIALS } from '../../shared/contracts.ts'
import { ROUTE_PREFIX } from '../../compat.ts'
import { NS, zh } from '../providers/codex-chatgpt/locales.ts'
import { useLineDict } from './line-locale.ts'

export interface LineProxySnapshot {
  lineProxies: LineProxiesDto
  noProxy: string | null
  detectedProxy: string | null
  activeProxies: Partial<Record<LineProxyProviderId, string | null>>
}

export interface LineProxySectionProps {
  /** Must be one of LINE_PROXY_PROVIDER_IDS. */
  line: LineProxyProviderId
  fetchSnapshot?: () => Promise<LineProxySnapshot>
  onSave?: (patch: SubscriptionPreferencesUpdateDto) => Promise<void>
  idPrefix?: string
  /** An already-held snapshot skips the extra `/proxy` request. */
  snapshot?: LineProxySnapshot | null
}

/** Proxy card for one provider line. Drafts stay local; the host's normalized answer replaces them after save. */
export function LineProxySection({ line, fetchSnapshot, onSave, idPrefix, snapshot: provided }: LineProxySectionProps): React.JSX.Element {
  const labels = useLineDict(NS, zh)
  // Defaults need stable identity: an inline arrow refetches every render.
  const readSnapshotFromRoute = useCallback(
    () => (fetchSnapshot ?? (() => fetchLineProxySnapshot(ROUTE_PREFIX)))(),
    [fetchSnapshot],
  )
  const writePreferences = useCallback(
    (patch: SubscriptionPreferencesUpdateDto) => (onSave ?? ((next: SubscriptionPreferencesUpdateDto) => savePreferences(ROUTE_PREFIX, next)))(patch),
    [onSave],
  )
  const [readSnapshot, setReadSnapshot] = useState<LineProxySnapshot | null>(null)
  const snapshot = provided !== undefined ? provided : readSnapshot
  const [customDraft, setCustomDraft] = useState<string | null>(null)
  const [noProxyDraft, setNoProxyDraft] = useState<string | null>(null)
  const [saving, setSaving] = useState<'line' | 'bypass' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const prefix = idPrefix ?? line

  const reload = useCallback(async (): Promise<void> => {
    if (provided !== undefined) return
    try {
      setReadSnapshot(await readSnapshotFromRoute())
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [provided, readSnapshotFromRoute])

  useEffect(() => {
    void reload()
  }, [reload])

  const config: LineProxyConfigDto | null = snapshot?.lineProxies?.[line] ?? null
  const mode: ProxyMode = config?.mode ?? 'auto'
  const activeProxy = snapshot?.activeProxies?.[line] ?? null

  const save = async (kind: 'line' | 'bypass', patch: SubscriptionPreferencesUpdateDto): Promise<void> => {
    setSaving(kind)
    setError(null)
    try {
      await writePreferences(patch)
      if (kind === 'line') setCustomDraft(null)
      else setNoProxyDraft(null)
      await reload()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSaving(null)
    }
  }

  const saveUrl = (): void => {
    const draft = customDraft?.trim()
    void save('line', { lineProxies: { [line]: { mode: 'custom', customProxyUrl: draft ? draft : null } } })
  }

  const saveBypass = (): void => {
    const draft = noProxyDraft?.trim()
    void save('bypass', { noProxy: draft ? draft : null })
  }

  return <section className="dsha-group" data-line-proxy={line}>
    <div className="dsha-grouphead"><h3>{labels.proxySettings}</h3></div>
    <div className="dsha-pref-row">
      <div>
        <strong>{labels.proxyMode}</strong>
        <p className="dsha-muted">{labels.proxyModeHint}</p>
      </div>
      <select
        className="dsha-select"
        aria-label={labels.proxyMode}
        value={mode}
        disabled={saving !== null}
        onChange={(event) => {
          const next = event.currentTarget.value as ProxyMode
          void save('line', {
            lineProxies: {
              [line]: { mode: next, customProxyUrl: next === 'custom' ? (config?.customProxyUrlRedacted ? KEEP_PROXY_CREDENTIALS : (config?.customProxyUrl ?? null)) : null },
            },
          })
        }}
      >
        <option value="auto">{labels.proxyModeAuto}</option>
        <option value="custom">{labels.proxyModeCustom}</option>
        <option value="direct">{labels.proxyModeDirect}</option>
      </select>
    </div>

    {mode === 'custom' ? <div className="dsha-context-settings">
      <div>
        <strong>{labels.customProxyUrl}</strong>
        <p className="dsha-muted">{labels.customProxyUrlHint}</p>
      </div>
      <div>
        <span className="dsh-codex-proxy-control">
          <input
            id={`${prefix}-proxy-url`}
            type="text"
            placeholder={labels.customProxyUrlPlaceholder}
            value={customDraft ?? (config?.customProxyUrl ?? '')}
            disabled={saving !== null}
            aria-label={labels.customProxyUrl}
            onChange={(event) => setCustomDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              saveUrl()
            }}
          />
          <button
            className="dsha-context-save"
            type="button"
            aria-label={labels.saveProxyUrl}
            disabled={saving !== null || customDraft === null}
            onClick={saveUrl}
          >
            {labels.save}
          </button>
        </span>
      </div>
    </div> : null}

    <p className="dsha-muted" data-line-proxy-active={line}>
      {activeProxy === null ? labels.proxyDirectActive : labels.proxyActiveTemplate.replace('{proxy}', activeProxy)}
    </p>

    <div className="dsha-context-settings" data-proxy-bypass>
      <div>
        <strong>{labels.noProxy}</strong>
        <p className="dsha-muted">{labels.noProxyHint}</p>
      </div>
      <div>
        <span className="dsh-codex-proxy-control">
          <input
            id={`${prefix}-no-proxy`}
            type="text"
            placeholder={labels.noProxyPlaceholder}
            value={noProxyDraft ?? (snapshot?.noProxy ?? '')}
            disabled={saving !== null}
            aria-label={labels.noProxy}
            onChange={(event) => setNoProxyDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              saveBypass()
            }}
          />
          <button
            className="dsha-context-save"
            type="button"
            aria-label={labels.saveNoProxy}
            disabled={saving !== null || noProxyDraft === null}
            onClick={saveBypass}
          >
            {labels.save}
          </button>
        </span>
      </div>
    </div>
    {error === null ? null : <p className="dsh-codex-error" role="status">{error}</p>}
  </section>
}

/** Every card reads the same route, so a save in one is visible to all. */
export async function fetchLineProxySnapshot(base: string): Promise<LineProxySnapshot> {
  const response = await fetch(`${base}/proxy`, { credentials: 'same-origin' })
  const envelope = await response.json() as ApiEnvelope<LineProxySnapshot>
  if (!response.ok || !envelope.ok) {
    throw new Error(envelope.ok ? `Proxy settings route failed (HTTP ${response.status})` : envelope.error.message)
  }
  return envelope.value
}

export async function savePreferences(base: string, patch: SubscriptionPreferencesUpdateDto): Promise<SubscriptionPreferencesDto> {
  const response = await fetch(`${base}/preferences/update`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  })
  const envelope = await response.json() as ApiEnvelope<SubscriptionPreferencesDto>
  if (!response.ok || !envelope.ok) {
    throw new Error(envelope.ok ? `Saving the proxy setting failed (HTTP ${response.status})` : envelope.error.message)
  }
  return envelope.value
}
