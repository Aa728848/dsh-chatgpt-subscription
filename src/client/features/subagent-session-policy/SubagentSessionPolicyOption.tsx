import { useCallback, useEffect, useRef, useState } from 'react'
import { SUBAGENT_SESSION_POLICY_PATH, type SubagentSessionPolicyDto } from '../../../shared/subagent-session-policy.ts'
import type { SubagentSessionPolicyLocaleKey } from './locales.ts'

type Translate = (key: SubagentSessionPolicyLocaleKey, params?: Record<string, string>) => string

export interface SubagentSessionPolicyApi {
  read(sessionId: string): Promise<SubagentSessionPolicyDto | null>
  write(sessionId: string, policy: SubagentSessionPolicyDto): Promise<SubagentSessionPolicyDto>
}

async function call(url: string, init?: RequestInit): Promise<SubagentSessionPolicyDto | null> {
  const response = await fetch(url, { ...init, credentials: 'same-origin' })
  const envelope = await response.json().catch(() => null) as { ok?: boolean; value?: SubagentSessionPolicyDto | null; error?: { message?: string } } | null
  if (!response.ok || envelope?.ok !== true) throw new Error(envelope?.error?.message ?? `HTTP ${response.status}`)
  return envelope.value ?? null
}

export const subagentSessionPolicyApi: SubagentSessionPolicyApi = {
  read: sessionId => call(`${SUBAGENT_SESSION_POLICY_PATH}?session=${encodeURIComponent(sessionId)}`),
  write: (sessionId, policy) => call(SUBAGENT_SESSION_POLICY_PATH, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, policy }),
  }).then(value => { if (value === null) throw new Error('Empty policy response'); return value }),
}

export interface SubagentSessionPolicyOptionProps {
  sessionId: string
  locked: boolean
  reportFailure: (message: string) => void
  t: Translate
  api?: SubagentSessionPolicyApi
}

/**
 * One model-menu row for this session's subagent routing.
 *
 * The editor expands under the row instead of opening a keyed pane: the selector
 * skins this plugin runs under do not implement `conversation.input.model.pane`,
 * and a menu entry that reports "this panel cannot be opened" is worse than a
 * bounded editor. The editor scrolls inside itself so the menu never grows past
 * the viewport, and the row reuses the compact row's type scale and height.
 */
export function SubagentSessionPolicyOption({ sessionId, locked, reportFailure, t, api = subagentSessionPolicyApi }: SubagentSessionPolicyOptionProps) {
  const [policy, setPolicy] = useState<SubagentSessionPolicyDto | null>(null)
  const [pending, setPending] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const mounted = useRef(true)
  const apiRef = useRef<SubagentSessionPolicyApi>(api)
  apiRef.current = api

  const refresh = useCallback(async () => {
    try {
      const next = await apiRef.current.read(sessionId)
      if (mounted.current) setPolicy(next)
    } catch { /* an unreachable Host keeps the row hidden instead of showing a broken control */ }
  }, [sessionId])

  useEffect(() => {
    mounted.current = true
    setPolicy(null)
    setExpanded(false)
    void refresh()
    return () => { mounted.current = false }
  }, [refresh])

  if (policy === null) return null
  const disabled = locked || pending
  const update = (next: SubagentSessionPolicyDto): void => {
    if (disabled) return
    setPolicy(next)
    setPending(true)
    void apiRef.current.write(sessionId, next).then(saved => {
      if (mounted.current) setPolicy(saved)
    }, (error: unknown) => {
      reportFailure(t('subagentErrorFailed', { message: error instanceof Error ? error.message : String(error) }))
      void refresh()
    }).finally(() => { if (mounted.current) setPending(false) })
  }
  const toggleRoute = (provider: string, model: string, checked: boolean): void => {
    const allowedModels = checked
      ? [...policy.allowedModels, { provider, model }]
      : policy.allowedModels.filter(route => route.provider !== provider || route.model !== model)
    const defaultModel = checked || policy.defaultModel?.provider !== provider || policy.defaultModel.model !== model
      ? policy.defaultModel : undefined
    update({ ...policy, allowedModels, defaultModel })
  }
  const routes = policy.availableModels ?? policy.allowedModels
  const summary = policy.defaultModel === undefined ? t('inherit') : `${policy.defaultModel.provider}/${policy.defaultModel.model}`

  return <>
    <button
      type="button"
      role="menuitem"
      className="dshcat-row dshsmp-entry"
      aria-expanded={expanded}
      disabled={locked}
      onClick={() => { setExpanded(value => !value) }}
    >
      <span className="dshcat-label"><span className="dshcat-name">{t('subagentLabel')}</span></span>
      <span className="dshcat-state" title={summary}>{summary}</span>
      <span className={`dshsmp-chevron${expanded ? ' dshsmp-chevron-open' : ''}`} aria-hidden="true" />
    </button>
    {expanded && <div className="dshsmp-editor">
      <label className="dshsmp-field"><span>{t('defaultModel')}</span>
        <select autoFocus aria-label={t('defaultModel')} disabled={disabled || !policy.enabled} value={policy.defaultModel === undefined ? '' : `${policy.defaultModel.provider}\0${policy.defaultModel.model}`} onChange={event => {
          const defaultModel = policy.allowedModels.find(route => `${route.provider}\0${route.model}` === event.target.value)
          update({ ...policy, defaultModel })
        }}>
          <option value="">{t('inherit')}</option>
          {policy.allowedModels.map(route => <option key={`${route.provider}\0${route.model}`} value={`${route.provider}\0${route.model}`}>{route.provider}/{route.model}</option>)}
        </select>
      </label>
      <div className="dshsmp-field"><span>{t('allowedModels')}</span>
        <div className="dshsmp-routes">
          {routes.map(route => <label className="dshsmp-route" key={`${route.provider}\0${route.model}`}>
            <input type="checkbox" checked={policy.allowedModels.some(allowed => allowed.provider === route.provider && allowed.model === route.model)} disabled={disabled} aria-label={`${route.provider}/${route.model}`} onChange={event => { toggleRoute(route.provider, route.model, event.target.checked) }} />
            <span title={`${route.provider}/${route.model}`}>{route.provider}/{route.model}</span>
          </label>)}
        </div>
      </div>
      <div className="dshcat-row"><span className="dshcat-name">{t('enabled')}</span><button type="button" role="switch" className="dshcat-switch" aria-checked={policy.enabled} aria-label={t('enabled')} disabled={disabled} onClick={() => { update({ ...policy, enabled: !policy.enabled }) }} /></div>
      <div className="dshcat-row"><span className="dshcat-name">{t('allowParentFork')}</span><button type="button" role="switch" className="dshcat-switch" aria-checked={policy.allowParentFork} aria-label={t('allowParentFork')} disabled={disabled} onClick={() => { update({ ...policy, allowParentFork: !policy.allowParentFork }) }} /></div>
      <p className="dshsmp-hint">{t('globalHint')}</p>
    </div>}
  </>
}
